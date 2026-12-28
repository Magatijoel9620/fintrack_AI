export const DAY_MS: number;
export function toMillis(value: unknown): number;
export function calculateInvoiceBalancesForAlerts(
  transactionRecords: Array<Record<string, unknown>>,
  paymentRecords: Array<Record<string, unknown>>,
  partyType: "customer" | "supplier",
  creditNotes?: Array<Record<string, unknown>>,
  asOf?: Date | number | string,
  includeSettled?: boolean,
): Array<{ invoiceId: string; invoiceNumber: string; partyId: string; createdAt: unknown; dueDate?: unknown; balanceCents: number; balance: number }>;
export function shouldNotifyForAlertState(state: Record<string, unknown> | undefined, active: boolean, periodKey?: string): boolean;
export function invoiceDueTimestamp(invoice: Record<string, unknown>, overdueAfterDays?: number): number;
export function evaluateBudgetThresholds(expenses: Array<Record<string, unknown>>, budget: number, now?: number): Array<{ threshold: number; usage: number; budget: number; percentage: number; month: string }>;
export function evaluateSubscriptionExpiry(subscription: Record<string, unknown> | undefined, now?: number): Array<{ kind: string; status?: string; threshold?: number; end?: number; daysRemaining?: number; key: string }>;
export function compareSalesPeriods(sales: Array<Record<string, unknown>>, salesReturns: Array<Record<string, unknown>>, now?: number): { current: number; previous: number; changePercent: number | null; direction: "down" | "up" | "stable" | "insufficient-baseline" };
