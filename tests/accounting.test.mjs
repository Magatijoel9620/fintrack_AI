import test from "node:test";
import assert from "node:assert/strict";
import {
  buildLedgerCore,
  customerBalanceCore,
  supplierBalanceCore,
  totalExpensesCore,
  operatingProfitCore,
  cashAfterExpensesCore,
  invoiceBalancesCore,
  invoiceAgingCore,
  allocatePaymentAcrossInvoicesCore,
  periodReturnAdjustmentsCore,
} from "../src/lib/accounting-core.mjs";

const customers = [{ id: "customer-1", name: "Customer One" }];
const suppliers = [{ id: "supplier-1", name: "Supplier One" }];

const sales = [{
  id: "sale-1",
  customerId: "customer-1",
  invoiceNumber: "INV-001",
  total: 1_000,
  amountPaid: 200,
  createdAt: "2026-12-01T10:00:00.000Z",
}];

const purchases = [{
  id: "purchase-1",
  supplierId: "supplier-1",
  invoiceNumber: "PUR-001",
  total: 800,
  amountPaid: 100,
  createdAt: "2026-12-01T11:00:00.000Z",
}];

const payments = [
  { id: "cust-payment-1", partyType: "customer", partyId: "customer-1", amount: 300, createdAt: "2026-12-05T10:00:00.000Z" },
  { id: "supplier-payment-1", partyType: "supplier", partyId: "supplier-1", amount: 250, createdAt: "2026-12-06T10:00:00.000Z" },
];

test("customer collections credit receivables and increase cash received", () => {
  const ledger = buildLedgerCore([], [], payments.slice(0, 1), customers, suppliers);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].debit, 0);
  assert.equal(ledger[0].credit, 300);
  assert.equal(ledger[0].cashIn, 300);
  assert.equal(ledger[0].cashOut, 0);
});

test("supplier payments debit payables and increase cash paid", () => {
  const ledger = buildLedgerCore([], [], payments.slice(1), customers, suppliers);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].debit, 250);
  assert.equal(ledger[0].credit, 0);
  assert.equal(ledger[0].cashIn, 0);
  assert.equal(ledger[0].cashOut, 250);
});

test("date-filtered customer balance includes all activity through the selected end date", () => {
  const laterPayment = { id: "later", partyType: "customer", partyId: "customer-1", amount: 200, createdAt: "2026-12-20T10:00:00.000Z" };
  assert.equal(customerBalanceCore("customer-1", sales, [...payments, laterPayment], "2026-12-10"), 500);
  assert.equal(customerBalanceCore("customer-1", sales, [...payments, laterPayment], "2026-12-31"), 300);
});

test("date-filtered supplier balance includes opening transactions and payments through period end", () => {
  const laterPayment = { id: "later", partyType: "supplier", partyId: "supplier-1", amount: 100, createdAt: "2026-12-20T10:00:00.000Z" };
  assert.equal(supplierBalanceCore("supplier-1", purchases, [...payments, laterPayment], "2026-12-10"), 450);
  assert.equal(supplierBalanceCore("supplier-1", purchases, [...payments, laterPayment], "2026-12-31"), 350);
});

test("general ledger preserves sale and purchase control-account directions", () => {
  const ledger = buildLedgerCore(sales, purchases, [], customers, suppliers);
  const sale = ledger.find((entry) => entry.type === "sale");
  const purchase = ledger.find((entry) => entry.type === "purchase");
  assert.equal(sale.debit, 1_000);
  assert.equal(sale.credit, 200);
  assert.equal(sale.cashIn, 200);
  assert.equal(purchase.debit, 100);
  assert.equal(purchase.credit, 800);
  assert.equal(purchase.cashOut, 100);
});


test("recorded expenses reduce operating profit and cash after expenses", () => {
  const expenses = [{ amount: 125 }, { amount: 75 }];
  assert.equal(totalExpensesCore(expenses), 200);
  assert.equal(operatingProfitCore(900, expenses), 700);
  assert.equal(cashAfterExpensesCore(350, expenses), 150);
});

test("voided expenses remain historical but are excluded from active spending and profit", () => {
  const expenses = [
    { id: "active", amount: 100 },
    { id: "voided", amount: 45, voided: true },
  ];
  assert.equal(totalExpensesCore(expenses), 100);
  assert.equal(operatingProfitCore(500, expenses), 400);
  assert.equal(cashAfterExpensesCore(250, expenses), 150);
});


test("period-end balances include the final local day but exclude the next local day", () => {
  // Build timestamps in the process-local timezone because the date-picker's
  // YYYY-MM-DD value represents the user's local calendar day, not UTC.
  const finalLocalDay = new Date(2026, 11, 10, 23, 59, 59, 999).toISOString();
  const nextLocalDay = new Date(2026, 11, 11, 0, 0, 0, 0).toISOString();
  const finalDaySale = { ...sales[0], id: "final-day", total: 50, amountPaid: 0, createdAt: finalLocalDay };
  const nextDaySale = { ...sales[0], id: "next-day", total: 75, amountPaid: 0, createdAt: nextLocalDay };

  assert.equal(
    customerBalanceCore("customer-1", [...sales, finalDaySale, nextDaySale], payments, "2026-12-10"),
    550,
  );
});


test("invoice-level payment allocation applies oldest customer invoices first", () => {
  const invoices = [
    { id: "inv-old", customerId: "customer-1", invoiceNumber: "INV-OLD", total: 100, amountPaid: 20, createdAt: "2026-12-01T09:00:00.000Z" },
    { id: "inv-new", customerId: "customer-1", invoiceNumber: "INV-NEW", total: 100, amountPaid: 0, createdAt: "2026-12-05T09:00:00.000Z" },
  ];
  const allocations = allocatePaymentAcrossInvoicesCore(invoices, [], "customer", "customer-1", 110);
  assert.deepEqual(allocations, [
    { invoiceId: "inv-old", invoiceNumber: "INV-OLD", amount: 80 },
    { invoiceId: "inv-new", invoiceNumber: "INV-NEW", amount: 30 },
  ]);
});

test("legacy unallocated account payments are replayed FIFO without mixing customer accounts", () => {
  const invoices = [
    { id: "a-old", customerId: "customer-1", invoiceNumber: "A-OLD", total: 100, amountPaid: 0, createdAt: "2026-12-01T09:00:00.000Z" },
    { id: "a-new", customerId: "customer-1", invoiceNumber: "A-NEW", total: 100, amountPaid: 0, createdAt: "2026-12-02T09:00:00.000Z" },
    { id: "b-only", customerId: "customer-2", invoiceNumber: "B-ONLY", total: 500, amountPaid: 0, createdAt: "2026-12-01T08:00:00.000Z" },
  ];
  const legacyPayments = [{ id: "legacy-pay", partyType: "customer", partyId: "customer-1", amount: 60, createdAt: "2026-12-03T09:00:00.000Z" }];
  const balances = invoiceBalancesCore(invoices, legacyPayments, "customer");
  assert.equal(balances.find((row) => row.invoiceId === "a-old").balance, 40);
  assert.equal(balances.find((row) => row.invoiceId === "a-new").balance, 100);
  assert.equal(balances.find((row) => row.invoiceId === "b-only").balance, 500);
});

test("invoice aging groups outstanding balances by days since invoice date", () => {
  const invoices = [
    { id: "age-15", customerId: "customer-1", invoiceNumber: "AGE-15", total: 100, amountPaid: 0, createdAt: "2026-12-12T09:00:00.000Z" },
    { id: "age-45", customerId: "customer-1", invoiceNumber: "AGE-45", total: 200, amountPaid: 50, createdAt: "2026-11-12T09:00:00.000Z" },
    { id: "age-75", customerId: "customer-1", invoiceNumber: "AGE-75", total: 300, amountPaid: 0, createdAt: "2026-10-13T09:00:00.000Z" },
    { id: "age-110", customerId: "customer-1", invoiceNumber: "AGE-110", total: 400, amountPaid: 0, createdAt: "2026-09-08T09:00:00.000Z" },
  ];
  const report = invoiceAgingCore(invoices, [], "customer", "2026-12-27");
  assert.equal(report.rows.length, 4);
  assert.equal(report.buckets["0-30"], 100);
  assert.equal(report.buckets["31-60"], 150);
  assert.equal(report.buckets["61-90"], 300);
  assert.equal(report.buckets["91+"], 400);
  assert.equal(report.total, 950);
});


test("legacy unallocated payments cannot settle invoices created after the payment", () => {
  const invoices = [
    { id: "future-invoice", customerId: "customer-1", invoiceNumber: "FUTURE-001", total: 100, amountPaid: 0, createdAt: "2026-12-05T10:00:00.000Z" },
  ];
  const earlierPayment = [{ id: "early-payment", partyType: "customer", partyId: "customer-1", amount: 100, createdAt: "2026-12-04T10:00:00.000Z" }];
  const balances = invoiceBalancesCore(invoices, earlierPayment, "customer");
  assert.equal(balances[0].balance, 100);
});


test("previous explicit invoice allocations are replayed before allocating a new payment", () => {
  const invoices = [
    { id: "allocated-old", customerId: "customer-1", invoiceNumber: "ALLOC-OLD", total: 100, amountPaid: 0, createdAt: "2026-12-01T09:00:00.000Z" },
    { id: "allocated-new", customerId: "customer-1", invoiceNumber: "ALLOC-NEW", total: 100, amountPaid: 0, createdAt: "2026-12-02T09:00:00.000Z" },
  ];
  const priorPayments = [{
    id: "explicit-payment",
    partyType: "customer",
    partyId: "customer-1",
    amount: 80,
    allocations: [{ invoiceId: "allocated-old", invoiceNumber: "ALLOC-OLD", amount: 80 }],
    createdAt: "2026-12-03T09:00:00.000Z",
  }];
  const balances = invoiceBalancesCore(invoices, priorPayments, "customer");
  assert.equal(balances.find((row) => row.invoiceId === "allocated-old").balance, 20);
  const next = allocatePaymentAcrossInvoicesCore(invoices, priorPayments, "customer", "customer-1", 40);
  assert.deepEqual(next, [
    { invoiceId: "allocated-old", invoiceNumber: "ALLOC-OLD", amount: 20 },
    { invoiceId: "allocated-new", invoiceNumber: "ALLOC-NEW", amount: 20 },
  ]);
});

test("sales returns credit receivables and record cash refunds; supplier returns debit payables", () => {
  const ledger = buildLedgerCore(
    sales, purchases, [], customers, suppliers,
    [{ id: "sr1", customerId: "customer-1", invoiceNumber: "INV-001", returnAmount: 120, refundAmount: 80, creditNoteAmount: 40, createdAt: "2026-12-04T09:00:00.000Z" }],
    [{ id: "pr1", supplierId: "supplier-1", invoiceNumber: "PUR-001", returnAmount: 90, refundAmount: 50, creditNoteAmount: 40, createdAt: "2026-12-05T09:00:00.000Z" }],
  );
  const salesReturn = ledger.find((entry) => entry.type === "sales-return");
  const purchaseReturn = ledger.find((entry) => entry.type === "purchase-return");
  assert.equal(salesReturn.credit, 40);
  assert.equal(salesReturn.cashOut, 80);
  assert.equal(purchaseReturn.debit, 40);
  assert.equal(purchaseReturn.cashIn, 50);
});


test("current-period returns from older invoices remain visible as negative period movements", () => {
  const totals = periodReturnAdjustmentsCore({
    grossSales: 0, salesTax: 0, cogs: 0, purchases: 0, purchaseTax: 0,
    salesReturns: 116, salesReturnTax: 16, salesReturnCogs: 70,
    purchaseReturns: 58, purchaseReturnTax: 8,
  });
  assert.equal(totals.grossSales, -116);
  assert.equal(totals.salesTax, -16);
  assert.equal(totals.cogs, -70);
  assert.equal(totals.purchases, -58);
  assert.equal(totals.purchaseTax, -8);
  assert.equal(totals.grossSales - totals.salesTax - totals.cogs, -30);
});
