const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

function allocateCents(weights, totalCents) {
  const clean = weights.map((value) => Math.max(0, Math.round(value)));
  const sum = clean.reduce((total, value) => total + value, 0);
  if (!Number.isSafeInteger(totalCents) || totalCents < 0 || totalCents > sum) {
    throw new Error("Return discount or tax allocation is invalid.");
  }
  if (!sum || !totalCents) return clean.map(() => 0);
  const parts = clean.map((weight, index) => {
    const exact = totalCents * weight / sum;
    return { index, cents: Math.floor(exact), remainder: exact - Math.floor(exact) };
  });
  let remaining = totalCents - parts.reduce((total, item) => total + item.cents, 0);
  for (const item of [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
    if (!remaining) break;
    item.cents += 1;
    remaining -= 1;
  }
  const result = new Array(clean.length).fill(0);
  for (const item of parts) result[item.index] = item.cents;
  return result;
}

/** Client-side estimate only; the trusted Cloud Function recomputes the final value. */
export function estimateReturnAmount(invoice, requestedItems, previousReturnItems = []) {
  if (!invoice || !Array.isArray(invoice.items) || !Array.isArray(requestedItems) || !Array.isArray(previousReturnItems)) return 0;
  const gross = invoice.items.map((item) => Math.round(roundMoney(Number(item.total ?? Number(item.quantity) * Number(item.unitPrice ?? item.unitCost))) * 100));
  const subtotal = gross.reduce((sum, cents) => sum + cents, 0);
  const discount = Math.round(roundMoney(Number(invoice.discount ?? 0)) * 100);
  if (discount > subtotal) throw new Error("Invoice discount exceeds its subtotal.");
  const discounts = allocateCents(gross, discount);
  const net = gross.map((cents, index) => cents - discounts[index]);
  const tax = Math.round(roundMoney(Number(invoice.tax ?? 0)) * 100);
  const taxes = allocateCents(net, tax);
  const byId = new Map(invoice.items.map((item, index) => [String(item.productId), { item, value: net[index] + taxes[index] }]));
  const previousByProduct = new Map();
  for (const previous of previousReturnItems) {
    const key = String(previous.productId ?? "");
    const quantity = Number(previous.quantity);
    if (key && Number.isFinite(quantity) && quantity > 0) previousByProduct.set(key, (previousByProduct.get(key) ?? 0) + quantity);
  }
  let total = 0;
  for (const requested of requestedItems) {
    const match = byId.get(String(requested.productId));
    if (!match) continue;
    const quantity = Number(requested.quantity);
    const originalQuantity = Number(match.item.quantity);
    const previousQuantity = previousByProduct.get(String(requested.productId)) ?? 0;
    if (!Number.isFinite(quantity) || quantity < 0 || !Number.isFinite(originalQuantity) || originalQuantity <= 0 || previousQuantity + quantity > originalQuantity + 0.0000001) continue;
    total += Math.round(match.value * (previousQuantity + quantity) / originalQuantity)
      - Math.round(match.value * previousQuantity / originalQuantity);
  }
  return roundMoney(total / 100);
}
