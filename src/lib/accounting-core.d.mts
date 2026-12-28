import type { AccountPayment, Customer, Purchase, Sale, Supplier } from "@/types";

export type InvoiceBalanceRow = { invoiceId: string; invoiceNumber: string; partyId: string; createdAt: string; balance: number };
export type InvoiceAgingRow = InvoiceBalanceRow & { ageDays: number; bucket: "0-30" | "31-60" | "61-90" | "91+" };
export function invoiceBalancesCore(transactionRecords: Array<Sale | Purchase>, paymentRecords: AccountPayment[], partyType: "customer" | "supplier", asOf?: string, creditNotes?: Array<{ partyType: "customer" | "supplier"; partyId: string; invoiceId: string; amount: number; createdAt: string }>): InvoiceBalanceRow[];
export function allocatePaymentAcrossInvoicesCore(transactionRecords: Array<Sale | Purchase>, paymentRecords: AccountPayment[], partyType: "customer" | "supplier", partyId: string, amount: number, creditNotes?: Array<{ partyType: "customer" | "supplier"; partyId: string; invoiceId: string; amount: number; createdAt: string }>): Array<{ invoiceId: string; invoiceNumber: string; amount: number }>;
export function invoiceAgingCore(transactionRecords: Array<Sale | Purchase>, paymentRecords: AccountPayment[], partyType: "customer" | "supplier", asOf?: string, creditNotes?: Array<{ partyType: "customer" | "supplier"; partyId: string; invoiceId: string; amount: number; createdAt: string }>): { rows: InvoiceAgingRow[]; buckets: Record<"0-30" | "31-60" | "61-90" | "91+", number>; total: number };
export function customerBalanceCore(customerId: string, sales: Sale[], payments: AccountPayment[], asOf?: string, creditNotes?: Array<{ partyType: "customer" | "supplier"; partyId: string; invoiceId: string; amount: number; createdAt: string }>): number;
export function supplierBalanceCore(supplierId: string, purchases: Purchase[], payments: AccountPayment[], asOf?: string, creditNotes?: Array<{ partyType: "customer" | "supplier"; partyId: string; invoiceId: string; amount: number; createdAt: string }>): number;
export function buildLedgerCore(
  sales: Sale[],
  purchases: Purchase[],
  payments: AccountPayment[],
  customers: Customer[],
  suppliers: Supplier[],
  salesReturns?: Array<{ id: string; createdAt: string; invoiceNumber: string; customerId?: string; creditNoteAmount: number; refundAmount: number }>,
  purchaseReturns?: Array<{ id: string; createdAt: string; invoiceNumber: string; supplierId?: string; creditNoteAmount: number; refundAmount: number }>,
): Array<{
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
}>;

export function totalExpensesCore(expenses?: Array<{ amount: number }>): number;
export function operatingProfitCore(grossProfit: number, expenses?: Array<{ amount: number }>): number;
export function cashAfterExpensesCore(netCashFlow: number, expenses?: Array<{ amount: number }>): number;

export function periodReturnAdjustmentsCore(input?: {
  grossSales?: number; salesTax?: number; cogs?: number; purchases?: number; purchaseTax?: number;
  salesReturns?: number; salesReturnTax?: number; salesReturnCogs?: number;
  purchaseReturns?: number; purchaseReturnTax?: number;
}): { grossSales: number; salesTax: number; cogs: number; purchases: number; purchaseTax: number };
