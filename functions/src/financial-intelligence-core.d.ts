export type UnusualExpenseSignal = {
  expenseId: string;
  category: string;
  amount: number;
  baselineMedian: number;
  sampleSize: number;
  ratio: number;
  createdAt: string;
};
export function evaluateUnusualExpenses(
  expenses: Array<Record<string, unknown>>,
  now?: Date | number,
  options?: { recentDays?: number; historyDays?: number; minimumSamples?: number; multiplier?: number },
): UnusualExpenseSignal[];
export type CashflowWarning = {
  severity: "warning" | "critical";
  liquidity: number;
  netMovement: number;
  dailyNetBurn: number;
  runwayDays: number | null;
  projectedBalance: number;
  historyDays: number;
  observedEntries: number;
  negativeBalance: boolean;
};
export function evaluateCashflowWarning(
  accounts: Array<Record<string, unknown>>,
  entries: Array<Record<string, unknown>>,
  now?: Date | number,
  options?: { historyDays?: number; warningDays?: number; criticalDays?: number; currency?: string },
): CashflowWarning | null;
export type GrossMarginWarning = {
  currentMargin: number;
  previousMargin: number;
  changePoints: number;
  currentRevenue: number;
  previousRevenue: number;
  currentGrossProfit: number;
  previousGrossProfit: number;
  periodDays: number;
};
export function evaluateGrossMarginTrend(
  sales: Array<Record<string, unknown>>,
  returns: Array<Record<string, unknown>>,
  now?: Date | number,
  options?: { periodDays?: number; marginDropPoints?: number },
): GrossMarginWarning | null;
