/**
 * Pure accounting calculations shared by the app and Node regression tests.
 * Dates are ISO strings in the current persisted data model.
 */
function endOfDayTimestamp(value) {
  if (!value) return Number.POSITIVE_INFINITY;
  // Date-picker values represent the user's local calendar day. Construct the
  // cutoff in local time so records late in the evening are not dropped when
  // their ISO timestamps are stored in UTC.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const parsed = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 23, 59, 59, 999)
    : new Date(value);
  const timestamp = parsed.getTime();
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

function recordsThrough(records, asOf) {
  if (!asOf) return records;
  const cutoff = endOfDayTimestamp(asOf);
  return records.filter((record) => {
    const timestamp = new Date(record.createdAt).getTime();
    return Number.isFinite(timestamp) && timestamp <= cutoff;
  });
}

function compareCreatedAt(a, b) {
  const left = new Date(a.createdAt || 0).getTime();
  const right = new Date(b.createdAt || 0).getTime();
  return (Number.isFinite(left) ? left : 0) - (Number.isFinite(right) ? right : 0)
    || String(a.id || "").localeCompare(String(b.id || ""));
}

/** Invoice-level balances, replaying legacy unallocated payments FIFO. */
export function invoiceBalancesCore(transactionRecords, paymentRecords, partyType, asOf, creditNotes = []) {
  const partyField = partyType === "customer" ? "customerId" : "supplierId";
  const invoices = recordsThrough(transactionRecords, asOf)
    .filter((invoice) => invoice?.[partyField])
    .map((invoice) => ({
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber || invoice.id,
      partyId: invoice[partyField],
      createdAt: invoice.createdAt,
      balanceCents: Math.max(0, Math.round((Number(invoice.total || 0) - Number(invoice.amountPaid || 0)) * 100)),
    }))
    .sort(compareCreatedAt);
  const byId = new Map(invoices.map((invoice) => [invoice.invoiceId, invoice]));
  const payments = recordsThrough(paymentRecords, asOf)
    .filter((payment) => payment.partyType === partyType)
    .map((record) => ({ ...record, __eventType: "payment" }));
  const credits = recordsThrough(creditNotes, asOf)
    .filter((note) => note.partyType === partyType)
    .map((record) => ({ ...record, __eventType: "credit-note" }));
  const events = [...payments, ...credits].sort(compareCreatedAt);

  const applyFifo = (cents, partyId, paymentDate) => {
    let remaining = cents;
    for (const invoice of invoices) {
      if (remaining <= 0) break;
      if (invoice.partyId !== partyId) continue;
      const invoiceDate = new Date(invoice.createdAt || 0).getTime();
      if (Number.isFinite(paymentDate) && Number.isFinite(invoiceDate) && invoiceDate > paymentDate) continue;
      const applied = Math.min(invoice.balanceCents, remaining);
      invoice.balanceCents -= applied;
      remaining -= applied;
    }
  };

  for (const event of events) {
    const paymentDate = new Date(event.createdAt || 0).getTime();
    if (event.__eventType === "credit-note") {
      const invoice = byId.get(event.invoiceId);
      if (!invoice || invoice.partyId !== event.partyId) continue;
      const creditCents = Math.max(0, Math.round(Number(event.amount || 0) * 100));
      invoice.balanceCents -= Math.min(invoice.balanceCents, creditCents);
      continue;
    }
    const payment = event;
    let remaining = Math.max(0, Math.round(Number(payment.amount || 0) * 100));
    if (Array.isArray(payment.allocations) && payment.allocations.length) {
      for (const allocation of payment.allocations) {
        if (remaining <= 0) break;
        const invoice = byId.get(allocation.invoiceId);
        const invoiceDate = invoice ? new Date(invoice.createdAt || 0).getTime() : Number.NaN;
        if (!invoice || invoice.partyId !== payment.partyId
          || (Number.isFinite(paymentDate) && Number.isFinite(invoiceDate) && invoiceDate > paymentDate)) continue;
        const requested = Math.max(0, Math.round(Number(allocation.amount || 0) * 100));
        const applied = Math.min(invoice.balanceCents, requested, remaining);
        invoice.balanceCents -= applied;
        remaining -= applied;
      }
    }
    if (remaining > 0) applyFifo(remaining, payment.partyId, paymentDate);
  }

  return invoices.map(({ balanceCents, ...invoice }) => ({
    ...invoice,
    balance: balanceCents / 100,
  }));
}

export function allocatePaymentAcrossInvoicesCore(transactionRecords, paymentRecords, partyType, partyId, amount, creditNotes = []) {
  const partyField = partyType === "customer" ? "customerId" : "supplierId";
  const balances = invoiceBalancesCore(
    transactionRecords.filter((invoice) => invoice?.[partyField] === partyId),
    paymentRecords.filter((payment) => payment.partyType === partyType && payment.partyId === partyId),
    partyType,
    undefined,
    creditNotes.filter((note) => note.partyType === partyType && note.partyId === partyId),
  );
  let remainingCents = Math.round(Number(amount) * 100);
  if (!Number.isSafeInteger(remainingCents) || remainingCents <= 0) throw new Error("Payment amount must be at least one cent.");
  const outstandingCents = balances.reduce((sum, invoice) => sum + Math.round(invoice.balance * 100), 0);
  if (remainingCents > outstandingCents) throw new Error("Payment exceeds the outstanding balance.");
  const allocations = [];
  for (const invoice of balances) {
    if (remainingCents <= 0) break;
    const available = Math.round(invoice.balance * 100);
    const applied = Math.min(available, remainingCents);
    if (!applied) continue;
    allocations.push({ invoiceId: invoice.invoiceId, invoiceNumber: invoice.invoiceNumber, amount: applied / 100 });
    remainingCents -= applied;
  }
  if (remainingCents) throw new Error("Payment could not be allocated exactly.");
  return allocations;
}

export function invoiceAgingCore(transactionRecords, paymentRecords, partyType, asOf, creditNotes = []) {
  const rows = invoiceBalancesCore(transactionRecords, paymentRecords, partyType, asOf, creditNotes)
    .filter((invoice) => invoice.balance > 0.000001)
    .map((invoice) => {
      const invoiceTimestamp = new Date(invoice.createdAt).getTime();
      const cutoff = asOf ? endOfDayTimestamp(asOf) : Date.now();
      const ageDays = Number.isFinite(invoiceTimestamp)
        ? Math.max(0, Math.floor((cutoff - invoiceTimestamp) / 86_400_000))
        : 0;
      const bucket = ageDays <= 30 ? "0-30" : ageDays <= 60 ? "31-60" : ageDays <= 90 ? "61-90" : "91+";
      return { ...invoice, ageDays, bucket };
    })
    .sort((a, b) => b.ageDays - a.ageDays || b.balance - a.balance);
  const buckets = {
    "0-30": 0,
    "31-60": 0,
    "61-90": 0,
    "91+": 0,
  };
  for (const row of rows) buckets[row.bucket] += row.balance;
  return { rows, buckets, total: rows.reduce((sum, row) => sum + row.balance, 0) };
}

export function customerBalanceCore(customerId, sales, payments, asOf, creditNotes = []) {
  return invoiceBalancesCore(sales, payments, "customer", asOf, creditNotes)
    .filter((invoice) => invoice.partyId === customerId)
    .reduce((sum, invoice) => sum + invoice.balance, 0);
}

export function supplierBalanceCore(supplierId, purchases, payments, asOf, creditNotes = []) {
  return invoiceBalancesCore(purchases, payments, "supplier", asOf, creditNotes)
    .filter((invoice) => invoice.partyId === supplierId)
    .reduce((sum, invoice) => sum + invoice.balance, 0);
}

export function buildLedgerCore(sales, purchases, payments, customers, suppliers, salesReturns = [], purchaseReturns = []) {
  const entries = [];
  for (const sale of sales) {
    const customer = customers.find((item) => item.id === sale.customerId)?.name || "Walk-in Customer";
    const paid = Number(sale.amountPaid || 0);
    entries.push({
      id: `sale-${sale.id}`,
      date: sale.createdAt,
      type: "sale",
      reference: sale.invoiceNumber,
      party: customer,
      debit: Number(sale.total),
      // Any amount collected on the invoice immediately reduces receivables.
      credit: paid,
      cashIn: paid,
      cashOut: 0,
      description: `Sale to ${customer}`,
    });
  }
  for (const purchase of purchases) {
    const supplier = suppliers.find((item) => item.id === purchase.supplierId)?.name || "Unspecified Supplier";
    const paid = Number(purchase.amountPaid || 0);
    entries.push({
      id: `purchase-${purchase.id}`,
      date: purchase.createdAt,
      type: "purchase",
      reference: purchase.invoiceNumber,
      party: supplier,
      // Any amount paid on receipt immediately reduces supplier payables.
      debit: paid,
      credit: Number(purchase.total),
      cashIn: 0,
      cashOut: paid,
      description: `Purchase from ${supplier}`,
    });
  }
  for (const record of salesReturns) {
    const customer = customers.find((item) => item.id === record.customerId)?.name || "Walk-in Customer";
    entries.push({
      id: `sales-return-${record.id}`,
      date: record.createdAt,
      type: "sales-return",
      reference: record.invoiceNumber,
      party: customer,
      debit: 0,
      credit: Number(record.creditNoteAmount || 0),
      cashIn: 0,
      cashOut: Number(record.refundAmount || 0),
      description: `Customer return for ${record.invoiceNumber}`,
    });
  }
  for (const record of purchaseReturns) {
    const supplier = suppliers.find((item) => item.id === record.supplierId)?.name || "Unspecified Supplier";
    entries.push({
      id: `purchase-return-${record.id}`,
      date: record.createdAt,
      type: "purchase-return",
      reference: record.invoiceNumber,
      party: supplier,
      debit: Number(record.creditNoteAmount || 0),
      credit: 0,
      cashIn: Number(record.refundAmount || 0),
      cashOut: 0,
      description: `Supplier return for ${record.invoiceNumber}`,
    });
  }
  for (const payment of payments) {
    const incoming = payment.partyType === "customer";
    const party = incoming
      ? customers.find((item) => item.id === payment.partyId)?.name
      : suppliers.find((item) => item.id === payment.partyId)?.name;
    entries.push({
      id: `payment-${payment.id}`,
      date: payment.createdAt,
      type: incoming ? "customer-payment" : "supplier-payment",
      reference: payment.reference || payment.id.slice(0, 8),
      party: party || "Unknown",
      // Customer collections credit receivables; supplier payments debit payables.
      debit: incoming ? 0 : Number(payment.amount),
      credit: incoming ? Number(payment.amount) : 0,
      cashIn: incoming ? Number(payment.amount) : 0,
      cashOut: incoming ? 0 : Number(payment.amount),
      description: `${incoming ? "Customer collection" : "Supplier payment"}${payment.note ? ` — ${payment.note}` : ""}`,
    });
  }
  return entries.sort((a, b) => b.date.localeCompare(a.date));
}

export function totalExpensesCore(expenses = []) {
  return expenses.reduce((sum, expense) => {
    const amount = Number(expense.amount);
    return sum + (expense.voided !== true && Number.isFinite(amount) && amount > 0 ? amount : 0);
  }, 0);
}

export function operatingProfitCore(grossProfit, expenses = []) {
  return Number(grossProfit) - totalExpensesCore(expenses);
}

export function cashAfterExpensesCore(netCashFlow, expenses = []) {
  return Number(netCashFlow) - totalExpensesCore(expenses);
}

/**
 * Returns are recognized in the period they are recorded. A return from an
 * earlier-period invoice can therefore make current-period sales, purchases
 * or COGS negative; clamping those movements to zero would hide the return.
 */
export function periodReturnAdjustmentsCore({
  grossSales = 0, salesTax = 0, cogs = 0, purchases = 0, purchaseTax = 0,
  salesReturns = 0, salesReturnTax = 0, salesReturnCogs = 0,
  purchaseReturns = 0, purchaseReturnTax = 0,
} = {}) {
  const finite = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
  return {
    grossSales: finite(grossSales) - finite(salesReturns),
    salesTax: finite(salesTax) - finite(salesReturnTax),
    cogs: finite(cogs) - finite(salesReturnCogs),
    purchases: finite(purchases) - finite(purchaseReturns),
    purchaseTax: finite(purchaseTax) - finite(purchaseReturnTax),
  };
}
