import type { AccountPayment, CreditNote, Customer, Expense, Product, Purchase, PurchaseReturn, Sale, SalesReturn, Supplier } from "@/types";
import { allocatePaymentAcrossInvoicesCore, buildLedgerCore, cashAfterExpensesCore, customerBalanceCore, invoiceAgingCore, operatingProfitCore, periodReturnAdjustmentsCore, supplierBalanceCore, totalExpensesCore } from "./accounting-core.mjs";

export type LedgerEntry = {
  id: string;
  date: string;
  type: "sale" | "purchase" | "customer-payment" | "supplier-payment" | "sales-return" | "purchase-return";
  reference: string;
  party: string;
  debit: number;
  credit: number;
  cashIn: number;
  cashOut: number;
  description: string;
};

export type FinancialSummary = {
  grossSales: number;
  salesTax: number;
  netSales: number;
  cogs: number;
  grossProfit: number;
  grossMargin: number;
  purchases: number;
  purchaseTax: number;
  operatingExpenses: number;
  operatingProfit: number;
  salesReturns: number;
  purchaseReturns: number;
  customerRefunds: number;
  supplierRefunds: number;
  customerReceivables: number;
  supplierPayables: number;
  customerCollections: number;
  supplierPayments: number;
  cashIn: number;
  cashOut: number;
  netCashFlow: number;
  cashAfterExpenses: number;
  inventoryValue: number;
};

export type SummaryOptions = {
  expenses?: Expense[];
  /** All-time records used to compute balances at the end of a selected period. */
  balanceSales?: Sale[];
  balancePurchases?: Purchase[];
  balancePayments?: AccountPayment[];
  creditNotes?: CreditNote[];
  salesReturns?: SalesReturn[];
  purchaseReturns?: PurchaseReturn[];
  balancesAsOf?: string;
};

export function saleCOGS(sale: Sale, products: Product[]) {
  return sale.items.reduce((sum, item) => {
    const cost = Number(item.unitCost ?? products.find((product) => product.id === item.productId)?.costPrice ?? 0);
    return sum + item.quantity * cost;
  }, 0);
}

export function customerBalance(customer: Customer, sales: Sale[], payments: AccountPayment[]) {
  return customerBalanceCore(customer.id, sales, payments);
}

export function customerBalanceAsOf(customer: Customer, sales: Sale[], payments: AccountPayment[], asOf?: string, creditNotes: CreditNote[] = []) {
  return customerBalanceCore(customer.id, sales, payments, asOf, creditNotes);
}

export function supplierBalance(supplier: Supplier, purchases: Purchase[], payments: AccountPayment[]) {
  return supplierBalanceCore(supplier.id, purchases, payments);
}

export function supplierBalanceAsOf(supplier: Supplier, purchases: Purchase[], payments: AccountPayment[], asOf?: string, creditNotes: CreditNote[] = []) {
  return supplierBalanceCore(supplier.id, purchases, payments, asOf, creditNotes);
}

export function allocateAccountPayment(
  records: Array<Sale | Purchase>,
  payments: AccountPayment[],
  partyType: "customer" | "supplier",
  partyId: string,
  amount: number,
  creditNotes: CreditNote[] = [],
) {
  return allocatePaymentAcrossInvoicesCore(records, payments, partyType, partyId, amount, creditNotes);
}

export function invoiceAging(
  records: Array<Sale | Purchase>,
  payments: AccountPayment[],
  partyType: "customer" | "supplier",
  asOf?: string,
  creditNotes: CreditNote[] = [],
) {
  return invoiceAgingCore(records, payments, partyType, asOf, creditNotes);
}

export function buildLedger(sales: Sale[], purchases: Purchase[], payments: AccountPayment[], customers: Customer[], suppliers: Supplier[], salesReturns: SalesReturn[] = [], purchaseReturns: PurchaseReturn[] = []): LedgerEntry[] {
  return buildLedgerCore(sales, purchases, payments, customers, suppliers, salesReturns, purchaseReturns);
}

export function summarize(
  sales: Sale[],
  purchases: Purchase[],
  payments: AccountPayment[],
  products: Product[],
  customers: Customer[],
  suppliers: Supplier[],
  options: SummaryOptions = {},
): FinancialSummary {
  const salesReturns = options.salesReturns ?? [];
  const purchaseReturns = options.purchaseReturns ?? [];
  const salesReturnTotal = salesReturns.reduce((sum, record) => sum + Number(record.returnAmount || 0), 0);
  const salesReturnTax = salesReturns.reduce((sum, record) => sum + Number(record.returnTaxAmount || 0), 0);
  const salesReturnCOGS = salesReturns.reduce((sum, record) => sum + Number(record.costOfGoodsReturned ?? record.items.reduce((lineSum, item) => lineSum + Number(item.quantity) * Number(item.unitCost || 0), 0)), 0);
  const purchaseReturnTotal = purchaseReturns.reduce((sum, record) => sum + Number(record.returnAmount || 0), 0);
  const purchaseReturnTax = purchaseReturns.reduce((sum, record) => sum + Number(record.returnTaxAmount || 0), 0);
  const customerRefunds = salesReturns.reduce((sum, record) => sum + Number(record.refundAmount || 0), 0);
  const supplierRefunds = purchaseReturns.reduce((sum, record) => sum + Number(record.refundAmount || 0), 0);
  const periodTotals = periodReturnAdjustmentsCore({
    grossSales: sales.reduce((sum, sale) => sum + sale.total, 0),
    salesTax: sales.reduce((sum, sale) => sum + sale.tax, 0),
    cogs: sales.reduce((sum, sale) => sum + saleCOGS(sale, products), 0),
    purchases: purchases.reduce((sum, purchase) => sum + purchase.total, 0),
    purchaseTax: purchases.reduce((sum, purchase) => sum + purchase.tax, 0),
    salesReturns: salesReturnTotal,
    salesReturnTax,
    salesReturnCogs: salesReturnCOGS,
    purchaseReturns: purchaseReturnTotal,
    purchaseReturnTax,
  });
  const { grossSales, salesTax, cogs, purchases: purchasesTotal, purchaseTax } = periodTotals;
  const netSales = grossSales - salesTax;
  const balanceSales = options.balanceSales ?? sales;
  const balancePurchases = options.balancePurchases ?? purchases;
  const balancePayments = options.balancePayments ?? payments;
  const creditNotes = options.creditNotes ?? [];
  const customerReceivables = customers.reduce(
    (sum, customer) => sum + customerBalanceAsOf(customer, balanceSales, balancePayments, options.balancesAsOf, creditNotes),
    0,
  );
  const supplierPayables = suppliers.reduce(
    (sum, supplier) => sum + supplierBalanceAsOf(supplier, balancePurchases, balancePayments, options.balancesAsOf, creditNotes),
    0,
  );
  const grossCustomerCollections = sales.reduce((sum, sale) => sum + Number(sale.amountPaid || 0), 0)
    + payments.filter((payment) => payment.partyType === "customer").reduce((sum, payment) => sum + payment.amount, 0);
  const grossSupplierPayments = purchases.reduce((sum, purchase) => sum + Number(purchase.amountPaid || 0), 0)
    + payments.filter((payment) => payment.partyType === "supplier").reduce((sum, payment) => sum + payment.amount, 0);
  const customerCollections = grossCustomerCollections - customerRefunds;
  const supplierPayments = grossSupplierPayments - supplierRefunds;
  const cashIn = grossCustomerCollections + supplierRefunds;
  const cashOut = grossSupplierPayments + customerRefunds;
  const grossProfit = netSales - cogs;
  const operatingExpenses = totalExpensesCore(options.expenses ?? []);
  const operatingProfit = operatingProfitCore(grossProfit, options.expenses ?? []);
  const netCashFlow = cashIn - cashOut;
  return {
    grossSales,
    salesTax,
    netSales,
    cogs,
    grossProfit,
    grossMargin: netSales > 0 ? grossProfit / netSales * 100 : 0,
    purchases: purchasesTotal,
    purchaseTax,
    operatingExpenses,
    operatingProfit,
    salesReturns: salesReturnTotal,
    purchaseReturns: purchaseReturnTotal,
    customerRefunds,
    supplierRefunds,
    customerReceivables,
    supplierPayables,
    customerCollections,
    supplierPayments,
    cashIn,
    cashOut,
    netCashFlow,
    cashAfterExpenses: cashAfterExpensesCore(netCashFlow, options.expenses ?? []),
    inventoryValue: products.reduce((sum, product) => sum + product.quantity * product.costPrice, 0),
  };
}

export function paymentMethodTotals(sales: Sale[], purchases: Purchase[], payments: AccountPayment[]) {
  const methods = ["cash", "mpesa", "card", "other"] as const;
  return methods.map((method) => ({
    method,
    salesIn: sales.filter((sale) => sale.paymentMethod === method).reduce((sum, sale) => sum + Number(sale.amountPaid || 0), 0),
    customerCollections: payments.filter((payment) => payment.partyType === "customer" && payment.paymentMethod === method).reduce((sum, payment) => sum + payment.amount, 0),
    purchaseOut: purchases.filter((purchase) => purchase.paymentMethod === method).reduce((sum, purchase) => sum + Number(purchase.amountPaid || 0), 0),
    supplierPayments: payments.filter((payment) => payment.partyType === "supplier" && payment.paymentMethod === method).reduce((sum, payment) => sum + payment.amount, 0),
  }));
}
