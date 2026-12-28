export type Currency = "KES" | "USD" | "EUR" | "GBP" | "JPY";
export const CURRENCY_SYMBOLS: Record<Currency, string> = { KES: "KSh", USD: "$", EUR: "€", GBP: "£", JPY: "¥" };
export type Unit = "pcs" | "kg" | "g" | "litres" | "boxes" | "cartons" | "dozens" | "metres";
export type StockMovementType = "opening" | "purchase" | "sale" | "stock-in" | "stock-out" | "adjustment" | "return" | "damage";
export type PaymentMethod = "cash" | "mpesa" | "card" | "credit" | "other";

export type Expense = {
  id: string;
  amount: number;
  merchant: string;
  category: string;
  date: string;
  paymentMethod?: PaymentMethod;
  financialAccountId?: string;
  financialEntryId?: string;
  createdAt?: string;
  voided?: boolean;
  voidedAt?: string;
  voidReason?: string;
};

export type Product = {
  id: string; businessId: string; lastStockMovementId?: string; name: string; sku: string; barcode?: string;
  category: string; supplierId?: string; unit: Unit; costPrice: number; sellingPrice: number;
  quantity: number; reorderLevel: number; description?: string; imageUrl?: string;
  isActive: boolean; createdAt: string; updatedAt: string;
};
export type Supplier = { id: string; businessId: string; name: string; phone?: string; email?: string; address?: string; balance: number; createdAt: string };
export type Customer = { id: string; businessId: string; name: string; phone?: string; email?: string; balance: number; createdAt: string };
export type StockMovement = { id: string; businessId: string; productId: string; productName: string; type: StockMovementType; quantity: number; previousQuantity?: number; newQuantity?: number; reference?: string; referenceType?: "sale" | "purchase"; referenceId?: string; note?: string; unitCost?: number; createdAt: string; createdBy?: string };
export type SaleItem = { productId: string; productName: string; quantity: number; unitPrice: number; total: number; unitCost?: number };
export type Sale = { id: string; businessId: string; invoiceNumber: string; customerId?: string; items: SaleItem[]; subtotal: number; discount: number; tax: number; total: number; paymentMethod: PaymentMethod; amountPaid: number; createdAt: string; stockMovementIds?: string[]; reversedAt?: string; reversalReason?: string };
export type PurchaseItem = { productId: string; productName: string; quantity: number; unitCost: number; total: number; discountAllocated?: number; effectiveUnitCost?: number };
export type Purchase = { id: string; businessId: string; invoiceNumber: string; supplierId?: string; items: PurchaseItem[]; subtotal: number; discount?: number; tax: number; total: number; paymentMethod?: PaymentMethod; amountPaid?: number; createdAt: string; stockMovementIds?: string[]; reversedAt?: string; reversalReason?: string };
export type InvoiceAllocation = { invoiceId: string; invoiceNumber: string; amount: number };
export type AccountPayment = { id: string; businessId: string; partyType: "customer" | "supplier"; partyId: string; amount: number; paymentMethod: PaymentMethod; reference?: string; note?: string; allocations?: InvoiceAllocation[]; allocationMethod?: "oldest-first"; createdAt: string; createdBy?: string; financialAccountId?: string; financialEntryId?: string };

export type FinancialAccount = {
  id: string; businessId: string; name: string; type: "cash" | "mpesa" | "bank";
  paymentMethod: Exclude<PaymentMethod, "credit">; currency: Currency; openingBalance: number;
  openingBalanceDate: string; currentBalance: number; isActive: boolean; createdAt: string; updatedAt?: string;
};
export type FinancialAccountEntry = {
  id: string; businessId: string; accountId: string; entryType: string; sourceType: string; sourceId: string;
  direction: "in" | "out"; amount: number; signedAmount: number; description: string; createdAt: string;
  reconciled?: boolean; reconciledAt?: string; statementLineId?: string; paymentMethod?: PaymentMethod;
  cashSessionId?: string; effectiveAt?: string;
};
export type CashSession = {
  id: string; businessId: string; accountId: string; openingFloat: number; status: "open" | "closed";
  openedAt: string; closedAt?: string; cashIn?: number; cashOut?: number; expectedClosing?: number;
  closingCounted?: number; variance?: number; varianceEntryId?: string; openingNote?: string; closingNote?: string;
};
export type BankStatementLine = {
  id: string; businessId: string; accountId: string; importId: string; postedAt: string; description: string;
  externalReference?: string; amount: number; direction: "in" | "out"; paymentMethod: Exclude<PaymentMethod, "credit">;
  status: "unmatched" | "matched" | "excluded"; matchedSourceType?: string; matchedSourceId?: string;
  matchedAt?: string; exclusionReason?: string;
};
export type BankStatementImport = {
  id: string; businessId: string; accountId: string; lineCount: number; lineIds: string[];
  periodStart?: string; periodEnd?: string;
  statementOpeningBalance: number; statementClosingBalance: number; calculatedClosingBalance: number;
  closingVariance: number; importedAt: string;
  reconciliationStatus?: "pending" | "reconciled" | "review";
  bookClosingBalance?: number; reconciliationVariance?: number;
  unmatchedLineCount?: number; excludedLineCount?: number; finalizedAt?: string; finalizedBy?: string;
};
export type CreditNote = {
  id: string; businessId: string; partyType: "customer" | "supplier"; partyId: string; invoiceId: string;
  invoiceNumber: string; returnId: string; amount: number; noteType: "sales-return" | "purchase-return"; createdAt: string;
};
export type SalesReturn = {
  id: string; businessId: string; saleId: string; invoiceNumber: string; customerId?: string;
  items: Array<{ productId: string; productName: string; quantity: number; unitPrice: number; unitCost: number; total: number }>;
  returnAmount: number; returnNetAmount?: number; returnTaxAmount?: number; costOfGoodsReturned?: number; refundAmount: number; refundMethod: string; creditNoteAmount: number; reason: string; createdAt: string;
};
export type PurchaseReturn = {
  id: string; businessId: string; purchaseId: string; invoiceNumber: string; supplierId?: string;
  items: Array<{ productId: string; productName: string; quantity: number; unitPrice: number; unitCost: number; total: number }>;
  returnAmount: number; returnNetAmount?: number; returnTaxAmount?: number; refundAmount: number; refundMethod: string; creditNoteAmount: number; reason: string; createdAt: string;
};
export type BusinessNotification = {
  id: string; businessId: string; type: string; severity: "info" | "success" | "warning" | "critical";
  title: string; message: string; createdAt: unknown; isRead: boolean; readAt?: unknown;
  actionView?: string; entityType?: string; entityId?: string; sourceKey?: string;
  delivery?: {
    email?: { status: string; attempts?: number; sentAt?: unknown; deliveredAt?: unknown; providerEventAt?: unknown; lastProviderEvent?: string; lastError?: string | null };
    push?: { status: string; attempts?: number; sentAt?: unknown; lastError?: string | null };
    updatedAt?: unknown;
  };
};

export type AuditEvent = {
  id: string; businessId: string; action: string; entityType: string; entityId: string; actorId: string;
  occurredAt: string; summary?: Record<string, unknown>;
};

export type BusinessSubscription = { planId: "trial" | "starter" | "growth" | "business"; status: "trialing" | "active" | "past_due" | "suspended" | "expired"; trialStartedAt?: { toDate?: () => Date } | string; trialEndsAt?: { toDate?: () => Date } | string; currentPeriodEnd?: { toDate?: () => Date } | string; updatedAt?: unknown };
export type Business = { id: string; name: string; currency: Currency; currencyLocked?: boolean; ownerId: string; createdAt: string; phone?: string; email?: string; address?: string; taxNumber?: string; logoUrl?: string; subscription?: BusinessSubscription };

export const DEFAULT_CATEGORIES = ["Electronics", "Office", "Home", "Food", "Clothing", "Hardware", "Other"];
