const MAX_MONEY = 1_000_000_000_000;
const MAX_QUANTITY = 1_000_000_000;
const MAX_LINE_ITEMS = 100;
const PAYMENT_METHODS = new Set(["cash", "mpesa", "card", "credit", "other"]);

export class IntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = "IntegrityError";
  }
}

function fail(message) {
  throw new IntegrityError(message);
}

export function finiteNumber(value, label, min = 0, max = MAX_MONEY) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    fail(`${label} must be a finite number between ${min} and ${max}.`);
  }
  return value;
}

export function roundMoney(value) {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_MONEY) fail("A monetary calculation exceeds the supported range.");
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function assertId(value, label = "Record ID") {
  if (typeof value !== "string" || value.length < 1 || value.length > 128 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    fail(`${label} is invalid.`);
  }
  return value;
}

export function assertText(value, label, max = 160, required = true) {
  if (typeof value !== "string") {
    if (!required && (value === undefined || value === null || value === "")) return undefined;
    fail(`${label} is required.`);
  }
  const clean = value.trim();
  if ((!clean && required) || clean.length > max) fail(`${label} must contain between ${required ? 1 : 0} and ${max} characters.`);
  return clean || undefined;
}

export function validatePaymentMethod(value) {
  if (typeof value !== "string" || !PAYMENT_METHODS.has(value)) fail("Payment method is invalid.");
  return value;
}

export function calculateTotals({ items, priceField, discount = 0, taxRate = 0, amountPaid = 0 }) {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_LINE_ITEMS) {
    fail(`A transaction must contain between 1 and ${MAX_LINE_ITEMS} items.`);
  }
  if (!["unitPrice", "unitCost"].includes(priceField)) fail("Transaction price field is invalid.");

  const normalizedItems = items.map((item, index) => {
    if (!item || typeof item !== "object") fail(`Item ${index + 1} is invalid.`);
    const productId = assertId(item.productId, `Item ${index + 1} product`);
    const quantity = finiteNumber(item.quantity, `Item ${index + 1} quantity`, Number.MIN_VALUE, MAX_QUANTITY);
    const rawUnitValue = finiteNumber(item[priceField], `Item ${index + 1} ${priceField}`);
    // Per-unit prices/costs may need sub-cent precision for fractional stock
    // units (for example, price per gram or millilitre). Invoice line totals
    // remain rounded to the workspace currency's minor unit.
    const unitValue = Math.round((rawUnitValue + Number.EPSILON) * 10_000) / 10_000;
    const total = roundMoney(quantity * unitValue);
    return { productId, quantity, [priceField]: unitValue, total };
  });

  const subtotal = roundMoney(normalizedItems.reduce((sum, item) => sum + item.total, 0));
  const normalizedDiscount = roundMoney(finiteNumber(discount, "Discount"));
  if (normalizedDiscount > subtotal) fail("Discount cannot exceed the transaction subtotal.");
  const normalizedTaxRate = finiteNumber(taxRate, "Tax rate", 0, 100);
  const taxableAmount = roundMoney(subtotal - normalizedDiscount);
  const tax = roundMoney(taxableAmount * normalizedTaxRate / 100);
  const total = roundMoney(taxableAmount + tax);
  const normalizedAmountPaid = roundMoney(finiteNumber(amountPaid, "Amount paid"));
  if (normalizedAmountPaid > total) fail("Amount paid cannot exceed the transaction total.");

  return {
    items: normalizedItems,
    subtotal,
    discount: normalizedDiscount,
    taxRate: normalizedTaxRate,
    tax,
    total,
    amountPaid: normalizedAmountPaid,
    balance: roundMoney(total - normalizedAmountPaid),
  };
}


export function assertUniqueProductIds(items, transactionLabel = "transaction") {
  if (!Array.isArray(items) || items.length === 0) fail("A transaction must contain at least one item.");
  const productIds = items.map((item, index) => assertId(item?.productId, `Item ${index + 1} product`));
  if (new Set(productIds).size !== productIds.length) {
    fail(`Each product may appear only once in a ${transactionLabel}. Combine quantities before saving.`);
  }
  return true;
}

export function calculateOutstandingBalance(transactionRecords, paymentRecords, partyType) {
  if (!Array.isArray(transactionRecords) || !Array.isArray(paymentRecords)) fail("Account history is invalid.");
  if (partyType !== "customer" && partyType !== "supplier") fail("Account party type is invalid.");
  const billed = transactionRecords.reduce((sum, record) => sum + finiteNumber(record.total, "Existing transaction total"), 0);
  const upfront = transactionRecords.reduce((sum, record) => sum + finiteNumber(record.amountPaid ?? 0, "Existing amount paid"), 0);
  const allocated = paymentRecords
    .filter((record) => record.partyType === partyType)
    .reduce((sum, record) => sum + finiteNumber(record.amount, "Existing account payment"), 0);
  return roundMoney(Math.max(0, billed - upfront - allocated));
}

export function validatePaymentAmount(amount) {
  const rounded = roundMoney(finiteNumber(amount, "Payment amount", Number.EPSILON));
  if (rounded <= 0) fail("Payment amount must be at least one cent.");
  return rounded;
}

export function calculateStockDelta(type, quantity, adjustmentDirection = "decrease") {
  const amount = finiteNumber(quantity, "Stock movement quantity", Number.MIN_VALUE, MAX_QUANTITY);
  const positiveTypes = new Set(["stock-in", "purchase", "return", "opening"]);
  const negativeTypes = new Set(["stock-out", "damage"]);
  if (type === "adjustment") {
    if (adjustmentDirection !== "increase" && adjustmentDirection !== "decrease") {
      fail("Adjustment direction must be increase or decrease.");
    }
    return adjustmentDirection === "increase" ? amount : -amount;
  }
  if (!positiveTypes.has(type) && !negativeTypes.has(type)) fail("Stock movement type is invalid.");
  return positiveTypes.has(type) ? amount : -amount;
}
