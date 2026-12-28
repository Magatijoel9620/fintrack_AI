import { finiteNumber, roundMoney } from "./financial-integrity.mjs";

const MAX_QUANTITY = 1_000_000_000;
const FRACTIONAL_UNITS = new Set(["kg", "g", "litres", "metres"]);

export function isFractionalUnit(unit) {
  return FRACTIONAL_UNITS.has(unit);
}

export function roundQuantity(value) {
  finiteNumber(value, "Quantity", 0, MAX_QUANTITY);
  const rounded = Math.round((value + Number.EPSILON) * 1_000) / 1_000;
  if (value > 0 && rounded === 0) {
    throw new Error("Quantity must be at least 0.001.");
  }
  return rounded;
}

export function roundQuantityDelta(value) {
  finiteNumber(value, "Quantity change", -MAX_QUANTITY, MAX_QUANTITY);
  return Math.sign(value) * (Math.round((Math.abs(value) + Number.EPSILON) * 1_000) / 1_000);
}

export function validateUnitQuantity(value, unit, label = "Quantity", allowZero = false) {
  finiteNumber(value, label, allowZero ? 0 : Number.MIN_VALUE, MAX_QUANTITY);
  if (!FRACTIONAL_UNITS.has(unit) && !Number.isInteger(value)) {
    throw new Error(`${label} must be a whole number for ${unit}.`);
  }
  return roundQuantity(value);
}

export function roundUnitPrice(value) {
  finiteNumber(value, "Unit price", 0, 1_000_000_000_000);
  return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}

export function roundUnitCost(value) {
  finiteNumber(value, "Unit cost", 0, 1_000_000_000_000);
  return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}

/**
 * Allocate an invoice-level purchase discount proportionally by each line's
 * pre-discount value. Recoverable tax is deliberately excluded from inventory
 * cost; tax remains on the purchase document for accounting/reporting.
 */
export function allocatePurchaseDiscount(items, discount = 0) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("A purchase must contain at least one item.");
  }

  const lineValues = items.map((item, index) => {
    const quantity = finiteNumber(item.quantity, `Item ${index + 1} quantity`, Number.MIN_VALUE, MAX_QUANTITY);
    const total = roundMoney(finiteNumber(item.total, `Item ${index + 1} total`));
    // Preserve the caller's purchase-line identity and pricing fields. The
    // transaction context needs these values when creating movements/records.
    return { ...item, quantity, total };
  });
  const subtotal = roundMoney(lineValues.reduce((sum, line) => sum + line.total, 0));
  const normalizedDiscount = roundMoney(finiteNumber(discount, "Purchase discount"));
  if (normalizedDiscount > subtotal) {
    throw new Error("Purchase discount cannot exceed the subtotal.");
  }

  let remainingDiscount = normalizedDiscount;
  return lineValues.map((line, index) => {
    const allocation = index === lineValues.length - 1
      ? remainingDiscount
      : subtotal > 0
        ? Math.min(remainingDiscount, roundMoney(normalizedDiscount * line.total / subtotal))
        : 0;
    remainingDiscount = roundMoney(remainingDiscount - allocation);
    const netLineCost = roundMoney(line.total - allocation);
    return {
      ...line,
      discountAllocated: allocation,
      effectiveUnitCost: roundUnitCost(netLineCost / line.quantity),
    };
  });
}

/** Weighted-average cost, using the existing on-hand valuation plus the net
 * value of the new receipt. This is a moving-average inventory method. */
export function calculateWeightedAverageCost({
  currentQuantity,
  currentUnitCost,
  receivedQuantity,
  receivedUnitCost,
}) {
  const onHand = finiteNumber(currentQuantity, "Current stock", 0, MAX_QUANTITY);
  const averageCost = finiteNumber(currentUnitCost, "Current average cost", 0, 1_000_000_000_000);
  const received = finiteNumber(receivedQuantity, "Received quantity", Number.MIN_VALUE, MAX_QUANTITY);
  const incomingCost = finiteNumber(receivedUnitCost, "Received unit cost", 0, 1_000_000_000_000);
  const totalQuantity = roundQuantity(onHand + received);
  if (onHand === 0) return roundUnitCost(incomingCost);
  const existingValue = onHand * averageCost;
  const incomingValue = received * incomingCost;
  return roundUnitCost((existingValue + incomingValue) / totalQuantity);
}
