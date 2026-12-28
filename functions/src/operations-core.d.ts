export class OperationsError extends Error {}
export function roundMoney(value: number): number;
export function allocateCents(weights: number[], totalCents: number): number[];
export function calculateReturnAmount(invoice: { items: Array<Record<string, unknown>>; discount?: number; tax?: number }, requestedItems: Array<{ productId: string; quantity: number }>): number;
export function calculateReturnBreakdown(invoice: { items: Array<Record<string, unknown>>; discount?: number; tax?: number }, requestedItems: Array<{ productId: string; quantity: number }>, previousReturnItems?: Array<{ productId: string; quantity: number }>): { netAmount: number; taxAmount: number; totalAmount: number };
export function splitReturnCredit(input: { returnAmount: number; outstandingBalance: number; refundablePaidBalance: number; requestedRefundAmount?: number }): { returnAmount: number; refundAmount: number; creditNoteAmount: number };
export function calculateCashSession(input: { openingFloat: number; signedEntries: Array<{ signedAmount: number }>; closingCounted?: number }): { openingFloat: number; cashIn: number; cashOut: number; expectedClosing: number; closingCounted: number | null; variance: number | null };
export function calculateStatementReconciliation(input: { statementClosingBalance: number; periodEnd: string; entries: Array<{ signedAmount?: number; createdAt?: string; effectiveAt?: string }>; arithmeticVariance?: number; excludedLineCount?: number; unmatchedLineCount?: number }): { bookClosingBalance: number; reconciliationVariance: number; status: "reconciled" | "review" };
export function validateStatementMatch(line: Record<string, unknown>, source: Record<string, unknown>): { matched: true; differenceDays: number };
