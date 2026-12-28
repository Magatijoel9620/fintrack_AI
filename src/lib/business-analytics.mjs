const DAY_MS = 24 * 60 * 60 * 1000;

function parseLocalDate(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  const parsed = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 12, 0, 0, 0)
    : new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function localDayStart(value) {
  if (!value) return Number.NEGATIVE_INFINITY;
  const date = parseLocalDate(value);
  return date ? new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime() : Number.NaN;
}

function localDayEnd(value) {
  if (!value) return Number.POSITIVE_INFINITY;
  const date = parseLocalDate(value);
  return date ? new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999).getTime() : Number.NaN;
}

export function isInLocalDateRange(value, from, to) {
  const date = parseLocalDate(value);
  if (!date) return false;
  const timestamp = date.getTime();
  const lower = localDayStart(from);
  const upper = localDayEnd(to);
  return timestamp >= lower && timestamp <= upper;
}

export function getComparableMonthRanges(now = new Date()) {
  const current = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (!Number.isFinite(current.getTime())) throw new Error("A valid comparison date is required.");
  const currentYear = current.getFullYear();
  const currentMonth = current.getMonth();
  const currentDay = current.getDate();
  const previousMonthLastDay = new Date(currentYear, currentMonth, 0).getDate();
  const previousEndDay = Math.min(currentDay, previousMonthLastDay);
  const currentRange = {
    from: dateKey(new Date(currentYear, currentMonth, 1, 12)),
    to: dateKey(current),
  };
  const previousRange = {
    from: dateKey(new Date(currentYear, currentMonth - 1, 1, 12)),
    to: dateKey(new Date(currentYear, currentMonth - 1, previousEndDay, 12)),
  };
  return { current: currentRange, previous: previousRange };
}

function safeAmount(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function total(records, field) {
  return records.reduce((sum, item) => sum + safeAmount(item?.[field]), 0);
}

function filterByRange(records = [], dateField = "createdAt", from, to) {
  return records.filter((record) => isInLocalDateRange(record?.[dateField], from, to));
}

/** Tax bridge based only on tax values explicitly stored on invoices and purchases. */
export function calculateRecordedTaxSummaryCore({
  sales = [], purchases = [], salesReturns = [], purchaseReturns = [], from, to,
} = {}) {
  const inRangeSales = filterByRange(sales, "createdAt", from, to);
  const inRangePurchases = filterByRange(purchases, "createdAt", from, to);
  const inRangeSalesReturns = filterByRange(salesReturns, "createdAt", from, to);
  const inRangePurchaseReturns = filterByRange(purchaseReturns, "createdAt", from, to);

  const outputTax = total(inRangeSales, "tax");
  const outputTaxReversed = total(inRangeSalesReturns, "returnTaxAmount");
  const inputTax = total(inRangePurchases, "tax");
  const inputTaxReversed = total(inRangePurchaseReturns, "returnTaxAmount");
  const netOutputTax = outputTax - outputTaxReversed;
  const netInputTax = inputTax - inputTaxReversed;

  return {
    outputTax,
    outputTaxReversed,
    netOutputTax,
    inputTax,
    inputTaxReversed,
    netInputTax,
    netTaxPosition: netOutputTax - netInputTax,
    salesCount: inRangeSales.length,
    purchaseCount: inRangePurchases.length,
    salesReturnCount: inRangeSalesReturns.length,
    purchaseReturnCount: inRangePurchaseReturns.length,
  };
}

export function summarizeExpensesByCategoryCore(expenses = [], from, to) {
  const totals = new Map();
  for (const expense of expenses) {
    if (expense?.voided === true || !isInLocalDateRange(expense?.date || expense?.createdAt, from, to)) continue;
    const amount = safeAmount(expense?.amount);
    if (amount <= 0) continue;
    const category = String(expense?.category || "Uncategorized").trim() || "Uncategorized";
    const current = totals.get(category) || { category, amount: 0, count: 0 };
    current.amount += amount;
    current.count += 1;
    totals.set(category, current);
  }
  const rows = [...totals.values()].sort((a, b) => b.amount - a.amount || a.category.localeCompare(b.category));
  const totalAmount = rows.reduce((sum, row) => sum + row.amount, 0);
  return rows.map((row) => ({ ...row, sharePercent: totalAmount > 0 ? row.amount / totalAmount * 100 : 0 }));
}

export function comparePeriodValueCore(currentValue, previousValue) {
  const current = safeAmount(currentValue);
  const previous = safeAmount(previousValue);
  const difference = current - previous;
  return {
    current,
    previous,
    difference,
    percentChange: previous === 0 ? null : difference / Math.abs(previous) * 100,
    direction: difference > 0.005 ? "up" : difference < -0.005 ? "down" : "flat",
    isNew: previous === 0 && current !== 0,
  };
}


function moneyCents(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return 0;
  return Math.round((amount + Number.EPSILON) * 100);
}

function allocateCentsByWeight(weights, totalCents) {
  const cleanWeights = weights.map((value) => Math.max(0, Math.round(Number(value) || 0)));
  const weightTotal = cleanWeights.reduce((sum, value) => sum + value, 0);
  const target = Math.min(weightTotal, Math.max(0, Math.round(Number(totalCents) || 0)));
  if (target === 0 || weightTotal === 0) return cleanWeights.map(() => 0);
  const parts = cleanWeights.map((weight, index) => {
    const exact = target * weight / weightTotal;
    const floor = Math.floor(exact);
    return { index, floor, remainder: exact - floor };
  });
  let remaining = target - parts.reduce((sum, part) => sum + part.floor, 0);
  for (const part of [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
    if (remaining <= 0) break;
    part.floor += 1;
    remaining -= 1;
  }
  const allocations = new Array(cleanWeights.length).fill(0);
  for (const part of parts) allocations[part.index] = part.floor;
  return allocations;
}

function invoiceNetLineCents(invoice) {
  const items = Array.isArray(invoice?.items) ? invoice.items : [];
  const gross = items.map((item) => moneyCents(item.total ?? safeAmount(item.quantity) * safeAmount(item.unitPrice)));
  const subtotal = gross.reduce((sum, value) => sum + Math.max(0, value), 0);
  const discount = Math.min(subtotal, Math.max(0, moneyCents(invoice?.discount ?? 0)));
  const allocations = allocateCentsByWeight(gross, discount);
  return items.map((item, index) => ({
    item,
    netCents: Math.max(0, Math.max(0, gross[index]) - allocations[index]),
  }));
}

/**
 * Product-level net revenue and gross profit with invoice discounts allocated
 * in cents and customer returns attributed to their original invoice lines.
 * `sales` is the selected-period set; `allSales` supplies original invoices
 * for returns that occur in a later reporting period.
 */
export function buildProductProfitabilityCore({ sales = [], allSales = sales, salesReturns = [], allSalesReturns = salesReturns, products = [] } = {}) {
  const productMap = new Map();
  const ensureProduct = (productId, name) => {
    const id = String(productId || `unknown-${name || "product"}`);
    if (!productMap.has(id)) {
      const product = products.find((item) => item.id === id);
      productMap.set(id, {
        id,
        name: String(name || product?.name || "Unknown product"),
        sold: 0,
        revenueCents: 0,
        cogs: 0,
        hasActivity: false,
      });
    }
    return productMap.get(id);
  };
  const productCosts = new Map(products.map((product) => [product.id, safeAmount(product.costPrice)]));

  for (const sale of sales) {
    if (!sale || !Array.isArray(sale.items)) continue;
    const lines = invoiceNetLineCents(sale);
    for (const { item, netCents } of lines) {
      const product = ensureProduct(item.productId, item.productName);
      const quantity = safeAmount(item.quantity);
      const unitCost = item.unitCost === undefined ? (productCosts.get(item.productId) || 0) : safeAmount(item.unitCost);
      product.sold += quantity;
      product.revenueCents += netCents;
      product.cogs += quantity * unitCost;
      product.hasActivity = true;
    }
  }

  const allSalesById = new Map(allSales.map((sale) => [sale.id, sale]));
  const returnedQuantities = new Map();
  const selectedReturnIds = new Set(salesReturns.map((record) => record.id));
  const orderedReturns = [...allSalesReturns].sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id || "").localeCompare(String(b.id || "")));
  for (const record of orderedReturns) {
    if (!record || !Array.isArray(record.items)) continue;
    const sale = allSalesById.get(record.saleId);
    const originalLines = sale ? invoiceNetLineCents(sale) : [];
    const originalByProduct = new Map(originalLines.map(({ item, netCents }) => [String(item.productId), { item, netCents }]));
    const fallbackWeights = record.items.map((item) => Math.max(0, moneyCents(item.total ?? safeAmount(item.quantity) * safeAmount(item.unitPrice))));
    const fallbackNetCents = Math.max(0, moneyCents(record.returnNetAmount ?? record.returnAmount ?? 0));
    const fallbackAllocations = allocateCentsByWeight(fallbackWeights, fallbackNetCents);

    record.items.forEach((item, index) => {
      const product = ensureProduct(item.productId, item.productName);
      const quantity = Math.max(0, safeAmount(item.quantity));
      if (quantity <= 0) return;
      let returnedRevenueCents = fallbackAllocations[index] || 0;
      const original = originalByProduct.get(String(item.productId));
      if (original && Number(original.item.quantity) > 0) {
        const key = `${record.saleId}:${item.productId}`;
        const priorQuantity = returnedQuantities.get(key) || 0;
        const nextQuantity = priorQuantity + quantity;
        const originalQuantity = Number(original.item.quantity);
        const priorCents = Math.round(original.netCents * priorQuantity / originalQuantity);
        const nextCents = Math.round(original.netCents * nextQuantity / originalQuantity);
        returnedRevenueCents = Math.max(0, nextCents - priorCents);
        returnedQuantities.set(key, nextQuantity);
      }
      const unitCost = item.unitCost === undefined ? (productCosts.get(item.productId) || 0) : safeAmount(item.unitCost);
      if (selectedReturnIds.has(record.id)) {
        product.sold -= quantity;
        product.revenueCents -= returnedRevenueCents;
        product.cogs -= quantity * unitCost;
        product.hasActivity = true;
      }
    });
  }

  return [...productMap.values()]
    .filter((product) => product.hasActivity)
    .map((product) => {
      const revenue = product.revenueCents / 100;
      const cogs = Number(product.cogs.toFixed(2));
      return {
        id: product.id,
        name: product.name,
        sold: Number(product.sold.toFixed(3)),
        revenue: Number(revenue.toFixed(2)),
        cogs,
        profit: Number((revenue - cogs).toFixed(2)),
      };
    })
    .sort((a, b) => b.profit - a.profit || a.name.localeCompare(b.name));
}

export function buildDailyBusinessTrendCore({ sales = [], salesReturns = [], expenses = [], products = [], now = new Date(), days = 14 } = {}) {
  const current = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  const count = Math.max(1, Math.min(90, Math.floor(Number(days) || 14)));
  if (!Number.isFinite(current.getTime())) throw new Error("A valid trend end date is required.");
  const productCosts = new Map(products.map((product) => [product.id, safeAmount(product.costPrice)]));
  const rows = new Map();

  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const day = new Date(current.getFullYear(), current.getMonth(), current.getDate() - offset, 12);
    rows.set(dateKey(day), {
      date: dateKey(day),
      label: day.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
      netSales: 0,
      cogs: 0,
      grossProfit: 0,
      expenses: 0,
      operatingProfit: 0,
    });
  }

  for (const sale of sales) {
    const date = parseLocalDate(sale?.createdAt);
    const row = date ? rows.get(dateKey(date)) : null;
    if (!row) continue;
    const net = safeAmount(sale.total) - safeAmount(sale.tax);
    const cogs = (Array.isArray(sale.items) ? sale.items : []).reduce((sum, item) => {
      const unitCost = item.unitCost === undefined ? (productCosts.get(item.productId) || 0) : safeAmount(item.unitCost);
      return sum + safeAmount(item.quantity) * unitCost;
    }, 0);
    row.netSales += net;
    row.cogs += cogs;
  }

  for (const record of salesReturns) {
    const date = parseLocalDate(record?.createdAt);
    const row = date ? rows.get(dateKey(date)) : null;
    if (!row) continue;
    const netReturned = safeAmount(record.returnNetAmount ?? record.returnAmount);
    const returnedCogs = record.costOfGoodsReturned === undefined
      ? (Array.isArray(record.items) ? record.items.reduce((sum, item) => sum + safeAmount(item.quantity) * safeAmount(item.unitCost), 0) : 0)
      : safeAmount(record.costOfGoodsReturned);
    row.netSales -= netReturned;
    row.cogs -= returnedCogs;
  }

  for (const expense of expenses) {
    if (expense?.voided === true) continue;
    const date = parseLocalDate(expense?.date || expense?.createdAt);
    const row = date ? rows.get(dateKey(date)) : null;
    if (row) row.expenses += Math.max(0, safeAmount(expense.amount));
  }

  return [...rows.values()].map((row) => {
    const grossProfit = row.netSales - row.cogs;
    return {
      ...row,
      netSales: Number(row.netSales.toFixed(2)),
      cogs: Number(row.cogs.toFixed(2)),
      grossProfit: Number(grossProfit.toFixed(2)),
      expenses: Number(row.expenses.toFixed(2)),
      operatingProfit: Number((grossProfit - row.expenses).toFixed(2)),
    };
  });
}
