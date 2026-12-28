import type { Expense, Product, Purchase, PurchaseReturn, Sale, SalesReturn } from "@/types";

export type LocalDateRange = { from: string; to: string };
export function isInLocalDateRange(value: string | Date | undefined | null, from?: string, to?: string): boolean;
export function getComparableMonthRanges(now?: Date | string): { current: LocalDateRange; previous: LocalDateRange };
export function calculateRecordedTaxSummaryCore(input?: {
  sales?: Sale[]; purchases?: Purchase[]; salesReturns?: SalesReturn[]; purchaseReturns?: PurchaseReturn[]; from?: string; to?: string;
}): {
  outputTax: number; outputTaxReversed: number; netOutputTax: number;
  inputTax: number; inputTaxReversed: number; netInputTax: number;
  netTaxPosition: number; salesCount: number; purchaseCount: number;
  salesReturnCount: number; purchaseReturnCount: number;
};
export function summarizeExpensesByCategoryCore(expenses?: Expense[], from?: string, to?: string): Array<{ category: string; amount: number; count: number; sharePercent: number }>;
export function comparePeriodValueCore(currentValue: number, previousValue: number): {
  current: number; previous: number; difference: number; percentChange: number | null;
  direction: "up" | "down" | "flat"; isNew: boolean;
};
export function buildProductProfitabilityCore(input?: {
  sales?: Sale[]; allSales?: Sale[]; salesReturns?: SalesReturn[]; allSalesReturns?: SalesReturn[]; products?: Product[];
}): Array<{ id: string; name: string; sold: number; revenue: number; cogs: number; profit: number }>;
export function buildDailyBusinessTrendCore(input?: {
  sales?: Sale[]; salesReturns?: SalesReturn[]; expenses?: Expense[]; products?: Product[]; now?: Date | string; days?: number;
}): Array<{ date: string; label: string; netSales: number; cogs: number; grossProfit: number; expenses: number; operatingProfit: number }>;
