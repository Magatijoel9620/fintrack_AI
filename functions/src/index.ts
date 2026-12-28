import { initializeApp, getApps } from "firebase-admin/app";
import { createHash } from "node:crypto";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { getMessaging } from "firebase-admin/messaging";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onCall, onRequest, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { logger } from "firebase-functions";
import {
  IntegrityError,
  assertId,
  assertText,
  allocatePaymentAcrossInvoices,
  calculateStockDelta,
  calculateTotals,
  allocatePurchaseDiscount,
  calculateWeightedAverageCost,
  finiteNumber,
  roundMoney,
  roundQuantity,
  roundUnitCost,
  roundUnitPrice,
  validateUnitQuantity,
  validatePaymentAmount,
  validatePaymentMethod,
} from "./financial-integrity.js";
import {
  calculateCashSession,
  calculateStatementReconciliation,
  calculateReturnBreakdown,
  splitReturnCredit,
  validateStatementMatch,
} from "./operations-core.js";
import {
  calculateInvoiceBalancesForAlerts,
  shouldNotifyForAlertState,
  invoiceDueTimestamp,
  evaluateBudgetThresholds,
  evaluateSubscriptionExpiry,
  compareSalesPeriods,
  toMillis,
} from "./notification-core.js";
import {
  evaluateUnusualExpenses,
  evaluateCashflowWarning,
  evaluateGrossMarginTrend,
} from "./financial-intelligence-core.js";
import {
  MAX_NOTIFICATION_DELIVERY_ATTEMPTS,
  notificationRetryDelayMs,
  isRetryableDeliveryHttpStatus,
  buildNotificationEmail,
  notificationEmailIdempotencyKey,
  resolveDeliveryChannelStatus,
  canRetryNotificationDeliveryChannel,
} from "./notification-delivery-core.js";
import { verifyResendWebhookSignature, mapResendDeliveryEvent } from "./notification-webhook-core.js";

if (!getApps().length) initializeApp();
const db = getFirestore();
const REGION = "europe-west1";
const DAY_MS = 24 * 60 * 60 * 1000;
const SUPPORTED_CURRENCIES = new Set(["KES", "USD", "EUR", "GBP", "JPY"]);
const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
const RESEND_WEBHOOK_SECRET = defineSecret("RESEND_WEBHOOK_SECRET");
const MAX_PUSH_DEVICES_PER_OWNER = 20;

function nairobiCalendarDate(value: Date | string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(value));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function callableError(error: unknown): never {
  if (error instanceof HttpsError) throw error;
  if (error instanceof IntegrityError) {
    logger.info("FinAI callable validation rejected", { message: error.message });
    throw new HttpsError("invalid-argument", error.message);
  }
  logger.error("FinAI callable failed", { error: error instanceof Error ? error.message : "unknown" });
  throw new HttpsError("internal", "The operation could not be completed. Please retry.");
}

function requireUid(request: { auth?: { uid: string } | null }): string {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in to continue.");
  return uid;
}

function activeSubscription(business: FirebaseFirestore.DocumentData): boolean {
  const subscription = business.subscription ?? {};
  if (subscription.status === "active") return true;
  if (subscription.status !== "trialing" || !subscription.trialEndsAt) return false;
  const end = typeof subscription.trialEndsAt.toDate === "function"
    ? subscription.trialEndsAt.toDate()
    : new Date(subscription.trialEndsAt);
  return Number.isFinite(end.getTime()) && end.getTime() > Date.now();
}

type SaleItemInput = { productId: string; quantity: number };
type PurchaseItemInput = { productId: string; quantity: number; unitCost: number };
function normalizeItemInput(raw: unknown, index: number, priceField: "unitPrice"): SaleItemInput;
function normalizeItemInput(raw: unknown, index: number, priceField: "unitCost"): PurchaseItemInput;
function normalizeItemInput(raw: unknown, index: number, priceField: "unitPrice" | "unitCost"): SaleItemInput | PurchaseItemInput {
  if (!raw || typeof raw !== "object") throw new HttpsError("invalid-argument", `Item ${index + 1} is invalid.`);
  const item = raw as Record<string, unknown>;
  return {
    productId: assertId(item.productId, `Item ${index + 1} product`),
    quantity: finiteNumber(item.quantity, `Item ${index + 1} quantity`, Number.MIN_VALUE, 1_000_000_000),
    ...(priceField === "unitCost" ? { unitCost: roundUnitCost(finiteNumber(item.unitCost, `Item ${index + 1} unit cost`)) } : {}),
  };
}

function asNumber(value: unknown, label: string): number {
  return finiteNumber(typeof value === "number" ? value : Number.NaN, label);
}

function saleInput(data: Record<string, unknown>) {
  const id = assertId(data.id, "Sale ID");
  const invoiceNumber = assertText(data.invoiceNumber, "Invoice number", 80)!;
  const paymentMethod = validatePaymentMethod(data.paymentMethod);
  const amountPaid = asNumber(data.amountPaid, "Amount paid");
  const discount = asNumber(data.discount ?? 0, "Discount");
  const taxRate = asNumber(data.taxRate ?? 0, "Tax rate");
  const customerId = data.customerId ? assertId(data.customerId, "Customer ID") : undefined;
  const expectedCurrency = typeof data.expectedCurrency === "string" && SUPPORTED_CURRENCIES.has(data.expectedCurrency) ? data.expectedCurrency : "";
  if (!expectedCurrency) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
  if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 100) throw new HttpsError("invalid-argument", "A sale must contain between 1 and 100 items.");
  const items = data.items.map((item, index) => normalizeItemInput(item, index, "unitPrice"));
  if (new Set(items.map((item) => item.productId)).size !== items.length) throw new HttpsError("invalid-argument", "Each product may appear only once in a sale.");
  if (paymentMethod === "credit" && !customerId) throw new HttpsError("failed-precondition", "Select a customer for a credit sale.");
  return { id, invoiceNumber, paymentMethod, amountPaid, discount, taxRate, customerId, expectedCurrency, items };
}

function purchaseInput(data: Record<string, unknown>) {
  const id = assertId(data.id, "Purchase ID");
  const invoiceNumber = assertText(data.invoiceNumber, "Supplier invoice number", 80)!;
  const paymentMethod = validatePaymentMethod(data.paymentMethod ?? "credit");
  const amountPaid = asNumber(data.amountPaid ?? 0, "Amount paid");
  const discount = asNumber(data.discount ?? 0, "Discount");
  const taxRate = asNumber(data.taxRate ?? 0, "Tax rate");
  const supplierId = data.supplierId ? assertId(data.supplierId, "Supplier ID") : undefined;
  const expectedCurrency = typeof data.expectedCurrency === "string" && SUPPORTED_CURRENCIES.has(data.expectedCurrency) ? data.expectedCurrency : "";
  if (!expectedCurrency) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
  if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 100) throw new HttpsError("invalid-argument", "A purchase must contain between 1 and 100 items.");
  const items = data.items.map((item, index) => normalizeItemInput(item, index, "unitCost"));
  if (new Set(items.map((item) => item.productId)).size !== items.length) throw new HttpsError("invalid-argument", "Each product may appear only once in a purchase.");
  return { id, invoiceNumber, paymentMethod, amountPaid, discount, taxRate, supplierId, expectedCurrency, items };
}

const PRODUCT_UNITS = new Set(["pcs", "kg", "g", "litres", "boxes", "cartons", "dozens", "metres"]);
const STOCK_MOVEMENT_TYPES = new Set(["stock-in", "stock-out", "adjustment", "damage", "return"]);

type ProductPayload = {
  id: string;
  name: string;
  sku: string;
  category: string;
  unit: string;
  costPrice: number;
  sellingPrice: number;
  quantity: number;
  reorderLevel: number;
  isActive: boolean;
  barcode?: string;
  supplierId?: string;
  description?: string;
  imageUrl?: string;
};

function productPayload(data: Record<string, unknown>): ProductPayload {
  const unit = data.unit;
  if (typeof unit !== "string" || !PRODUCT_UNITS.has(unit)) throw new HttpsError("invalid-argument", "Product unit is invalid.");
  if (typeof data.isActive !== "boolean") throw new HttpsError("invalid-argument", "Product status is invalid.");
  const barcode = assertText(data.barcode, "Barcode", 100, false);
  const supplierId = data.supplierId ? assertId(data.supplierId, "Supplier ID") : undefined;
  const description = assertText(data.description, "Description", 1000, false);
  const imageUrl = assertText(data.imageUrl, "Product image URL", 2048, false);
  return {
    id: assertId(data.id, "Product ID"),
    name: assertText(data.name, "Product name", 160)!,
    sku: assertText(data.sku, "SKU", 80)!,
    category: assertText(data.category, "Category", 80)!,
    unit,
    costPrice: roundUnitCost(finiteNumber(data.costPrice, "Cost price")),
    sellingPrice: roundUnitPrice(finiteNumber(data.sellingPrice, "Selling price")),
    quantity: validateUnitQuantity(finiteNumber(data.quantity, "Stock quantity", 0, 1_000_000_000), unit, "Stock quantity", true),
    reorderLevel: validateUnitQuantity(finiteNumber(data.reorderLevel, "Reorder level", 0, 1_000_000_000), unit, "Reorder level", true),
    isActive: data.isActive,
    ...(barcode ? { barcode } : {}),
    ...(supplierId ? { supplierId } : {}),
    ...(description ? { description } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };
}


async function requireOwnedActiveBusiness(
  transaction: FirebaseFirestore.Transaction,
  businessRef: FirebaseFirestore.DocumentReference,
  uid: string,
): Promise<FirebaseFirestore.DocumentData> {
  const business = await transaction.get(businessRef);
  const data = business.data();
  if (!business.exists || data?.ownerId !== uid || data?.id !== uid) {
    throw new HttpsError("permission-denied", "This account does not own this business workspace.");
  }
  if (!activeSubscription(data)) throw new HttpsError("failed-precondition", "Your subscription is not active.");
  return data;
}

function assertExpectedCurrency(business: FirebaseFirestore.DocumentData, expectedCurrency: string): void {
  if (business.currency !== expectedCurrency) {
    throw new HttpsError("failed-precondition", "Workspace currency changed in another session. Refresh and review this transaction before saving.");
  }
}

function lockWorkspaceCurrency(
  transaction: FirebaseFirestore.Transaction,
  businessRef: FirebaseFirestore.DocumentReference,
  business: FirebaseFirestore.DocumentData,
): void {
  // Keep the one-way lock, but avoid rewriting the workspace document on
  // every transaction once it is already locked (reduces contention).
  if (business.currencyLocked !== true) {
    transaction.update(businessRef, { currencyLocked: true });
  }
}

function appendAuditEvent(
  transaction: FirebaseFirestore.Transaction,
  businessRef: FirebaseFirestore.DocumentReference,
  uid: string,
  action: string,
  entityType: string,
  entityId: string,
  occurredAt: string,
  summary: Record<string, unknown> = {},
): void {
  const auditRef = businessRef.collection("auditEvents").doc();
  transaction.create(auditRef, {
    id: auditRef.id,
    businessId: uid,
    action,
    entityType,
    entityId,
    actorId: uid,
    occurredAt,
    summary,
  });
}

const ACCOUNT_PAYMENT_METHODS = new Set(["cash", "mpesa", "card", "other"]);
const ACCOUNT_TYPES = new Set(["cash", "mpesa", "bank"]);
const MANUAL_ENTRY_TYPES = new Set(["bank-fee", "bank-interest", "cash-adjustment", "owner-injection", "owner-withdrawal", "other"]);

async function postAccountEntryForTransaction(
  transaction: FirebaseFirestore.Transaction,
  businessRef: FirebaseFirestore.DocumentReference,
  uid: string,
  paymentMethod: string,
  amountValue: number,
  direction: "in" | "out",
  sourceType: string,
  sourceId: string,
  timestamp: string,
  description: string,
  reconciliationLineId?: string,
  options: { attachToOpenCashSession?: boolean; effectiveAt?: string } = {},
): Promise<{ accountId: string; entryId: string } | null> {
  const amount = roundMoney(finiteNumber(amountValue, "Account movement amount"));
  if (amount <= 0 || paymentMethod === "credit") return null;
  if (!ACCOUNT_PAYMENT_METHODS.has(paymentMethod)) throw new HttpsError("invalid-argument", "Account payment method is invalid.");
  const accountQuery = businessRef.collection("financialAccounts")
    .where("paymentMethod", "==", paymentMethod)
    .where("isActive", "==", true)
    .limit(2);
  const accounts = await transaction.get(accountQuery);
  if (accounts.empty) return null; // Existing workspaces may not have treasury accounts yet.
  if (accounts.size > 1) throw new HttpsError("failed-precondition", `More than one active financial account is mapped to ${paymentMethod}. Keep one default account per payment method.`);
  const accountSnapshot = accounts.docs[0];
  const accountRef = accountSnapshot.ref;
  const accountData = accountSnapshot.data();
  let cashSessionId: string | undefined;
  if (accountData?.type === "cash" && options.attachToOpenCashSession !== false) {
    const openSessionSnapshot = await transaction.get(
      businessRef.collection("cashSessions").where("accountId", "==", accountRef.id).where("status", "==", "open").limit(1),
    );
    if (!openSessionSnapshot.empty) cashSessionId = openSessionSnapshot.docs[0].id;
  }
  const entryId = `source_${sourceType}_${sourceId}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
  const entryRef = accountRef.collection("entries").doc(entryId);
  const existingEntry = await transaction.get(entryRef);
  if (existingEntry.exists) {
    const existing = existingEntry.data()!;
    if (String(existing.sourceType) !== sourceType || String(existing.sourceId) !== sourceId
      || String(existing.direction) !== direction || Math.abs(Number(existing.amount) - amount) > 0.01) {
      throw new HttpsError("failed-precondition", "An existing cashbook entry does not agree with the source transaction.");
    }
    if (reconciliationLineId) transaction.update(entryRef, { reconciled: true, reconciledAt: timestamp, statementLineId: reconciliationLineId });
    return { accountId: accountRef.id, entryId };
  }
  const account = accountSnapshot.data();
  const signedAmount = direction === "in" ? amount : -amount;
  const currentBalance = finiteNumber(Number(account.currentBalance ?? account.openingBalance ?? 0), "Financial account balance", -1_000_000_000_000, 1_000_000_000_000);
  const nextBalance = roundMoney(currentBalance + signedAmount);
  if (account.type !== "bank" && nextBalance < 0) {
    throw new HttpsError("failed-precondition", `${account.name} would fall below zero. Record an opening balance or review the payment method.`);
  }
  transaction.update(accountRef, { currentBalance: nextBalance, updatedAt: timestamp });
  transaction.create(entryRef, {
    id: entryId,
    businessId: uid,
    accountId: accountRef.id,
    entryType: sourceType,
    sourceType,
    sourceId,
    direction,
    amount,
    signedAmount,
    paymentMethod,
    description,
    createdAt: timestamp,
    ...(options.effectiveAt ? { effectiveAt: options.effectiveAt } : {}),
    ...(cashSessionId ? { cashSessionId } : {}),
    reconciled: Boolean(reconciliationLineId),
    ...(reconciliationLineId ? { reconciledAt: timestamp, statementLineId: reconciliationLineId } : {}),
  });
  appendAuditEvent(transaction, businessRef, uid, "financial-entry.posted", "financial-entry", entryId, timestamp, {
    accountId: accountRef.id, sourceType, direction, amount,
  });
  return { accountId: accountRef.id, entryId };
}

async function postEntryToAccount(
  transaction: FirebaseFirestore.Transaction,
  businessRef: FirebaseFirestore.DocumentReference,
  uid: string,
  accountSnapshot: FirebaseFirestore.DocumentSnapshot,
  entryId: string,
  direction: "in" | "out",
  amountValue: number,
  entryType: string,
  description: string,
  timestamp: string,
  sourceType = "manual",
  sourceId = entryId,
  idempotencyHash?: string,
  reconciliationLineId?: string,
  options: { attachToOpenCashSession?: boolean; effectiveAt?: string } = {},
): Promise<void> {
  const amount = roundMoney(finiteNumber(amountValue, "Account entry amount"));
  if (amount <= 0) throw new HttpsError("invalid-argument", "Account entry amount must be greater than zero.");
  const account = accountSnapshot.data();
  if (!account || account.isActive !== true) throw new HttpsError("failed-precondition", "The selected financial account is inactive.");
  const accountRef = accountSnapshot.ref;
  let cashSessionId: string | undefined;
  if (account.type === "cash" && options.attachToOpenCashSession !== false) {
    const openSessionSnapshot = await transaction.get(
      businessRef.collection("cashSessions").where("accountId", "==", accountRef.id).where("status", "==", "open").limit(1),
    );
    if (!openSessionSnapshot.empty) cashSessionId = openSessionSnapshot.docs[0].id;
  }
  const entryRef = accountRef.collection("entries").doc(entryId);
  const existing = await transaction.get(entryRef);
  if (existing.exists) throw new HttpsError("already-exists", "This financial entry has already been recorded.");
  const signedAmount = direction === "in" ? amount : -amount;
  const balance = finiteNumber(Number(account.currentBalance ?? account.openingBalance ?? 0), "Financial account balance", -1_000_000_000_000, 1_000_000_000_000);
  const nextBalance = roundMoney(balance + signedAmount);
  if (account.type !== "bank" && nextBalance < 0) throw new HttpsError("failed-precondition", "This entry would make a cash or M-Pesa balance negative.");
  transaction.update(accountRef, { currentBalance: nextBalance, updatedAt: timestamp });
  transaction.create(entryRef, {
    id: entryId, businessId: uid, accountId: accountRef.id, entryType, sourceType, sourceId,
    direction, amount, signedAmount, description, createdAt: timestamp, reconciled: false,
    ...(cashSessionId ? { cashSessionId } : {}),
    ...(options.effectiveAt ? { effectiveAt: options.effectiveAt } : {}),
    ...(idempotencyHash ? { idempotencyHash } : {}),
    ...(reconciliationLineId ? { reconciled: true, reconciledAt: timestamp, statementLineId: reconciliationLineId } : {}),
  });
  appendAuditEvent(transaction, businessRef, uid, "financial-entry.posted", "financial-entry", entryId, timestamp, {
    accountId: accountRef.id, entryType, direction, amount,
  });
}

function invoiceIndexId(kind: "sale" | "purchase", invoiceNumber: string): string {
  const normalized = invoiceNumber.trim().toLocaleLowerCase("en");
  const digest = createHash("sha256").update(`${kind}:${normalized}`).digest("hex");
  return `${kind}_${digest}`;
}

function normalizeProductIdentifier(value: string): string {
  return value.trim().normalize("NFKC").toLocaleLowerCase("en");
}

function productUniqueIndexId(kind: "sku" | "barcode", value: string): string {
  const normalized = normalizeProductIdentifier(value);
  return `${kind}_${createHash("sha256").update(`${kind}:${normalized}`).digest("hex")}`;
}

function requestHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function ensureIdempotentRecord<T extends FirebaseFirestore.DocumentData>(
  existing: FirebaseFirestore.DocumentSnapshot,
  hash: string,
  label: string,
): T | null {
  if (!existing.exists) return null;
  const data = existing.data()!;
  if (data.idempotencyHash !== hash) {
    throw new HttpsError("already-exists", `This ${label} ID has already been used or cannot be safely retried.`);
  }
  return data as T;
}

/**
 * Server-authoritative, idempotent workspace provisioning. Existing business
 * documents and subscriptions are never overwritten or reset here.
 */
export const ensureBusinessProvisioned = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const reference = db.doc(`businesses/${uid}`);
    return await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(reference);
      if (snapshot.exists) {
        const existing = snapshot.data()!;
        if (existing.ownerId !== uid || existing.id !== uid) {
          throw new HttpsError("permission-denied", "An existing business record is not owned by this account. No data was changed.");
        }
        return { created: false, businessId: uid };
      }
      const started = new Date();
      const ends = new Date(started.getTime() + 21 * DAY_MS);
      const displayName = typeof request.auth?.token.name === "string" ? request.auth.token.name.trim().slice(0, 80) : "";
      transaction.create(reference, {
        id: uid,
        name: displayName ? `${displayName}'s Business` : "My Business",
        currency: "KES",
        ownerId: uid,
        createdAt: started.toISOString(),
        subscription: {
          planId: "trial",
          status: "trialing",
          trialStartedAt: Timestamp.fromDate(started),
          trialEndsAt: Timestamp.fromDate(ends),
          updatedAt: Timestamp.fromDate(started),
        },
      });
      return { created: true, businessId: uid };
    });
  } catch (error) { return callableError(error); }
});

/** Create product and opening stock history atomically in the trusted backend. */
export const createProduct = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const input = productPayload(data);
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const productRef = businessRef.collection("products").doc(input.id);
    const productIndex = businessRef.collection("productIndex");
    const skuIndexRef = productIndex.doc(productUniqueIndexId("sku", input.sku));
    const barcodeIndexRef = input.barcode ? productIndex.doc(productUniqueIndexId("barcode", input.barcode)) : null;
    const idempotencyHash = requestHash({ input, expectedCurrency });
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const [existing, skuIndex, barcodeIndex, existingProducts] = await Promise.all([
        transaction.get(productRef),
        transaction.get(skuIndexRef),
        barcodeIndexRef ? transaction.get(barcodeIndexRef) : Promise.resolve(null),
        // Product creation is infrequent; the full normalized scan also
        // protects catalog rows created before the unique index existed.
        transaction.get(businessRef.collection("products")),
      ]);
      if (existing.exists) {
        const retry = ensureIdempotentRecord<Record<string, unknown>>(existing, idempotencyHash, "product creation");
        if (retry) return retry;
        throw new HttpsError("already-exists", "This product ID already exists with different details.");
      }
      const legacySkuCollision = existingProducts.docs.some((document) =>
        normalizeProductIdentifier(String(document.data().sku ?? "")) === normalizeProductIdentifier(input.sku),
      );
      const legacyBarcodeCollision = input.barcode
        ? existingProducts.docs.some((document) =>
          normalizeProductIdentifier(String(document.data().barcode ?? "")) === normalizeProductIdentifier(input.barcode!),
        )
        : false;
      if (skuIndex.exists || legacySkuCollision) throw new HttpsError("already-exists", "That SKU is already in use.");
      if (barcodeIndex?.exists || legacyBarcodeCollision) throw new HttpsError("already-exists", "That barcode is already assigned to another product.");
      const timestamp = new Date().toISOString();
      const movementRef = input.quantity > 0 ? businessRef.collection("stockMovements").doc() : null;
      const product = {
        ...input,
        businessId: uid,
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(movementRef ? { lastStockMovementId: movementRef.id } : {}),
        idempotencyHash,
      };
      transaction.create(productRef, product);
      transaction.create(skuIndexRef, {
        id: skuIndexRef.id,
        kind: "sku",
        normalizedValue: input.sku.trim().normalize("NFKC").toLocaleLowerCase("en"),
        productId: input.id,
        createdAt: timestamp,
      });
      if (barcodeIndexRef && input.barcode) {
        transaction.create(barcodeIndexRef, {
          id: barcodeIndexRef.id,
          kind: "barcode",
          normalizedValue: input.barcode.trim().normalize("NFKC").toLocaleLowerCase("en"),
          productId: input.id,
          createdAt: timestamp,
        });
      }
      if (movementRef) {
        transaction.create(movementRef, {
          id: movementRef.id,
          businessId: uid,
          productId: input.id,
          productName: input.name,
          type: "opening",
          quantity: input.quantity,
          previousQuantity: 0,
          newQuantity: input.quantity,
          unitCost: input.costPrice,
          reference: "Opening stock",
          createdAt: timestamp,
          createdBy: uid,
        });
      }
      appendAuditEvent(transaction, businessRef, uid, "product.created", "product", input.id, timestamp, { sku: input.sku, openingQuantity: input.quantity });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return product;
    });
  } catch (error) { return callableError(error); }
});

/** Update product master data without allowing stock/cost edits to bypass history. */
export const updateProduct = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const input = productPayload(data);
    const expectedQuantity = finiteNumber(data.expectedQuantity, "Expected stock", 0, 1_000_000_000);
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const productRef = businessRef.collection("products").doc(input.id);
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const currentSnapshot = await transaction.get(productRef);
      if (!currentSnapshot.exists) throw new HttpsError("not-found", "Product not found.");
      const current = currentSnapshot.data()!;
      const productIndex = businessRef.collection("productIndex");
      const oldSkuIndexRef = productIndex.doc(productUniqueIndexId("sku", String(current.sku)));
      const newSkuIndexRef = productIndex.doc(productUniqueIndexId("sku", input.sku));
      const oldBarcodeIndexRef = current.barcode
        ? productIndex.doc(productUniqueIndexId("barcode", String(current.barcode)))
        : null;
      const newBarcodeIndexRef = input.barcode
        ? productIndex.doc(productUniqueIndexId("barcode", input.barcode))
        : null;
      const [oldSkuIndex, newSkuIndex, oldBarcodeIndex, newBarcodeIndex, existingProducts] = await Promise.all([
        transaction.get(oldSkuIndexRef),
        transaction.get(newSkuIndexRef),
        oldBarcodeIndexRef ? transaction.get(oldBarcodeIndexRef) : Promise.resolve(null),
        newBarcodeIndexRef ? transaction.get(newBarcodeIndexRef) : Promise.resolve(null),
        transaction.get(businessRef.collection("products")),
      ]);
      const legacySkuCollision = existingProducts.docs.some((document) => document.id !== input.id
        && normalizeProductIdentifier(String(document.data().sku ?? "")) === normalizeProductIdentifier(input.sku));
      const legacyBarcodeCollision = input.barcode
        ? existingProducts.docs.some((document) => document.id !== input.id
          && normalizeProductIdentifier(String(document.data().barcode ?? "")) === normalizeProductIdentifier(input.barcode!))
        : false;
      if ((newSkuIndex.exists && newSkuIndex.data()?.productId !== input.id) || legacySkuCollision) {
        throw new HttpsError("already-exists", "That SKU is already in use.");
      }
      if ((newBarcodeIndex?.exists && newBarcodeIndex.data()?.productId !== input.id) || legacyBarcodeCollision) {
        throw new HttpsError("already-exists", "That barcode is already assigned to another product.");
      }
      const currentQuantity = finiteNumber(current.quantity, "Stored product stock", 0, 1_000_000_000);
      if (currentQuantity !== expectedQuantity) throw new HttpsError("aborted", "Stock changed while the product editor was open. Refresh and try again.");
      if (input.quantity !== currentQuantity) throw new HttpsError("failed-precondition", "Use Stock Movements to change on-hand stock so a reason is recorded in the audit trail.");
      const hasStockHistory = currentQuantity > 0 || Boolean(current.lastStockMovementId);
      if (hasStockHistory && input.unit !== current.unit) throw new HttpsError("failed-precondition", "A product unit cannot change after stock movements exist.");
      if (hasStockHistory && roundUnitCost(input.costPrice) !== roundUnitCost(Number(current.costPrice))) {
        throw new HttpsError("failed-precondition", "Average cost is maintained automatically from purchase receipts.");
      }
      const timestamp = new Date().toISOString();
      const response = {
        ...input,
        businessId: uid,
        createdAt: current.createdAt,
        updatedAt: timestamp,
        ...(current.lastStockMovementId ? { lastStockMovementId: current.lastStockMovementId } : {}),
      };
      transaction.update(productRef, {
        ...response,
        ...(input.barcode ? {} : { barcode: FieldValue.delete() }),
      });
      transaction.set(newSkuIndexRef, {
        id: newSkuIndexRef.id,
        kind: "sku",
        normalizedValue: input.sku.trim().normalize("NFKC").toLocaleLowerCase("en"),
        productId: input.id,
        updatedAt: timestamp,
      });
      if (oldSkuIndexRef.path !== newSkuIndexRef.path && oldSkuIndex.exists && oldSkuIndex.data()?.productId === input.id) {
        transaction.delete(oldSkuIndexRef);
      }
      if (newBarcodeIndexRef && input.barcode) {
        transaction.set(newBarcodeIndexRef, {
          id: newBarcodeIndexRef.id,
          kind: "barcode",
          normalizedValue: input.barcode.trim().normalize("NFKC").toLocaleLowerCase("en"),
          productId: input.id,
          updatedAt: timestamp,
        });
      }
      if (oldBarcodeIndexRef && oldBarcodeIndexRef.path !== newBarcodeIndexRef?.path && oldBarcodeIndex?.exists && oldBarcodeIndex.data()?.productId === input.id) {
        transaction.delete(oldBarcodeIndexRef);
      }
      appendAuditEvent(transaction, businessRef, uid, "product.updated", "product", input.id, timestamp, { sku: input.sku });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return response;
    });
  } catch (error) { return callableError(error); }
});

/** Manual stock changes are append-only and atomic with the product balance. */
export const adjustStock = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const movementId = assertId(data.id, "Movement ID");
    const productId = assertId(data.productId, "Product ID");
    const type = typeof data.type === "string" ? data.type : "";
    if (!STOCK_MOVEMENT_TYPES.has(type)) throw new HttpsError("invalid-argument", "Manual stock movement type is invalid.");
    const note = assertText(data.note, "Movement note", 500, false);
    const reference = assertText(data.reference, "Movement reference", 100, false);
    const directionValue = data.direction;
    if (type === "adjustment" && directionValue !== "increase" && directionValue !== "decrease") {
      throw new HttpsError("invalid-argument", "Choose whether the stock adjustment increases or decreases inventory.");
    }
    const direction = directionValue === "increase" ? "increase" : "decrease";
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    if ((type === "adjustment" || type === "damage") && !note) throw new HttpsError("invalid-argument", "A reason is required for this stock movement.");
    const businessRef = db.doc(`businesses/${uid}`);
    const productRef = businessRef.collection("products").doc(productId);
    const movementRef = businessRef.collection("stockMovements").doc(movementId);
    const movementHash = requestHash({ movementId, productId, type, quantity: data.quantity, direction, note, reference, expectedCurrency });
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const [productSnapshot, existingMovement] = await Promise.all([
        transaction.get(productRef), transaction.get(movementRef),
      ]);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existingMovement, movementHash, "stock movement");
      if (retry) return retry;
      if (!productSnapshot.exists) throw new HttpsError("not-found", "Product not found.");
      const product = productSnapshot.data()!;
      if (product.isActive === false) throw new HttpsError("failed-precondition", "Archived products cannot receive stock movements.");
      const current = validateUnitQuantity(Number(product.quantity), String(product.unit), "Stored product stock", true);
      const amount = validateUnitQuantity(data.quantity as number, String(product.unit), "Movement quantity");
      const delta = roundQuantity(calculateStockDelta(type, amount, direction));
      const next = roundQuantity(current + delta);
      if (next < 0) throw new HttpsError("failed-precondition", "Not enough stock available.");
      const timestamp = new Date().toISOString();
      const movement = {
        id: movementId,
        businessId: uid,
        productId,
        productName: assertText(product.name, "Product name", 160)!,
        type,
        quantity: delta,
        previousQuantity: current,
        newQuantity: next,
        unitCost: roundUnitCost(Number(product.costPrice)),
        ...(note ? { note } : {}),
        ...(reference ? { reference } : {}),
        createdAt: timestamp,
        createdBy: uid,
        idempotencyHash: movementHash,
      };
      transaction.update(productRef, { quantity: next, updatedAt: timestamp, lastStockMovementId: movementId });
      transaction.create(movementRef, movement);
      appendAuditEvent(transaction, businessRef, uid, "stock.adjusted", "stock-movement", movementId, timestamp, { productId, type, quantity: delta, previousQuantity: current, newQuantity: next, note: note ?? "" });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return movement;
    });
  } catch (error) { return callableError(error); }
});

/** Soft-delete a product with history; permanently remove only a history-free record. */
export const deleteProduct = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const productId = assertId(data.productId, "Product ID");
    const businessRef = db.doc(`businesses/${uid}`);
    const productRef = businessRef.collection("products").doc(productId);
    const movementsQuery = businessRef.collection("stockMovements").where("productId", "==", productId).limit(1);
    return await db.runTransaction(async (transaction) => {
      await requireOwnedActiveBusiness(transaction, businessRef, uid);
      const [productSnapshot, movementHistory] = await Promise.all([
        transaction.get(productRef), transaction.get(movementsQuery),
      ]);
      if (!productSnapshot.exists) return { deleted: true, archived: false };
      if (!movementHistory.empty) {
        const timestamp = new Date().toISOString();
        transaction.update(productRef, { isActive: false, updatedAt: timestamp });
        appendAuditEvent(transaction, businessRef, uid, "product.archived", "product", productId, timestamp, {});
        return { deleted: false, archived: true };
      }
      const product = productSnapshot.data()!;
      const index = businessRef.collection("productIndex");
      const skuRef = index.doc(productUniqueIndexId("sku", String(product.sku)));
      const barcodeRef = product.barcode ? index.doc(productUniqueIndexId("barcode", String(product.barcode))) : null;
      const [skuIndex, barcodeIndex] = await Promise.all([
        transaction.get(skuRef),
        barcodeRef ? transaction.get(barcodeRef) : Promise.resolve(null),
      ]);
      transaction.delete(productRef);
      if (skuIndex.exists && skuIndex.data()?.productId === productId) transaction.delete(skuRef);
      if (barcodeRef && barcodeIndex?.exists && barcodeIndex.data()?.productId === productId) transaction.delete(barcodeRef);
      appendAuditEvent(transaction, businessRef, uid, "product.deleted", "product", productId, new Date().toISOString(), {});
      return { deleted: true, archived: false };
    });
  } catch (error) { return callableError(error); }
});

/**
 * Record a sale using server-read product prices and stock. The request ID is
 * an idempotency key; the invoice index prevents concurrent duplicate numbers.
 */
export const recordSale = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const input = saleInput((request.data ?? {}) as Record<string, unknown>);
    const hash = requestHash(input);
    const businessRef = db.doc(`businesses/${uid}`);
    const saleRef = businessRef.collection("sales").doc(input.id);
    const invoiceRef = businessRef.collection("invoiceIndex").doc(invoiceIndexId("sale", input.invoiceNumber));
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, input.expectedCurrency);
      const [existingSale, invoiceLock, matchingInvoiceNumbers] = await Promise.all([
        transaction.get(saleRef),
        transaction.get(invoiceRef),
        transaction.get(businessRef.collection("sales").where("invoiceNumber", "==", input.invoiceNumber).limit(1)),
      ]);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existingSale, hash, "sale");
      if (retry) return retry;
      if (invoiceLock.exists || !matchingInvoiceNumbers.empty) {
        throw new HttpsError("already-exists", "That invoice number has already been used for a sale.");
      }
      const userPreferencesSnapshot = await transaction.get(db.doc(`users/${uid}`));
      const notificationPreferences = userPreferencesSnapshot.data()?.businessPreferences?.notificationPreferences ?? {};
      const notifySale = notificationPreferences.salesRecorded === true;
      const customerRef = input.customerId ? businessRef.collection("customers").doc(input.customerId) : undefined;
      const productRefs = input.items.map((item) => businessRef.collection("products").doc(item.productId));
      const reads = await Promise.all([
        ...(customerRef ? [transaction.get(customerRef)] : []),
        ...productRefs.map((reference) => transaction.get(reference)),
      ]);
      let readIndex = 0;
      let customerSnapshot: FirebaseFirestore.DocumentSnapshot | undefined;
      if (customerRef) {
        customerSnapshot = reads[readIndex++];
        if (!customerSnapshot.exists) throw new HttpsError("not-found", "The selected customer does not exist in this business.");
      }
      const productSnapshots = reads.slice(readIndex);
      const normalizedItems = input.items.map((item, index) => {
        const snapshot = productSnapshots[index];
        if (!snapshot.exists) throw new HttpsError("not-found", `Product ${item.productId} no longer exists.`);
        const product = snapshot.data()!;
        if (product.isActive === false) throw new HttpsError("failed-precondition", `${product.name ?? "A product"} is archived and cannot be sold.`);
        const quantity = validateUnitQuantity(item.quantity, String(product.unit), `Sale quantity for ${product.name}`);
        const stock = validateUnitQuantity(Number(product.quantity), String(product.unit), `${product.name} stock`, true);
        if (stock < quantity) throw new HttpsError("failed-precondition", `Insufficient stock for ${product.name ?? item.productId}.`);
        return {
          productId: item.productId,
          productName: assertText(product.name, "Product name", 160)!,
          quantity,
          unitPrice: roundUnitPrice(finiteNumber(product.sellingPrice, "Stored selling price")),
          unitCost: roundUnitCost(finiteNumber(product.costPrice, "Stored average cost")),
          stock,
          productRef: snapshot.ref,
        };
      });
      const totals = calculateTotals({ items: normalizedItems, priceField: "unitPrice", discount: input.discount, taxRate: input.taxRate, amountPaid: input.amountPaid });
      if (input.paymentMethod !== "credit" && totals.amountPaid !== totals.total) {
        throw new HttpsError("failed-precondition", "A non-credit sale must be paid in full.");
      }
      const timestamp = new Date().toISOString();
      const movements = totals.items.map((item, index) => {
        const normalized = normalizedItems[index];
        const movementRef = businessRef.collection("stockMovements").doc();
        return {
          ref: movementRef,
          data: {
            id: movementRef.id,
            businessId: uid,
            productId: item.productId,
            productName: normalized.productName,
            type: "sale",
            quantity: -item.quantity,
            previousQuantity: normalized.stock,
            newQuantity: roundQuantity(normalized.stock - item.quantity),
            unitCost: normalized.unitCost,
            reference: input.invoiceNumber,
            referenceType: "sale",
            referenceId: input.id,
            createdAt: timestamp,
            createdBy: uid,
          },
        };
      });
      const sale = {
        id: input.id,
        businessId: uid,
        invoiceNumber: input.invoiceNumber,
        ...(input.customerId ? { customerId: input.customerId } : {}),
        items: totals.items.map((item, index) => ({
          productId: item.productId,
          productName: normalizedItems[index].productName,
          quantity: item.quantity,
          unitPrice: roundUnitPrice(item.unitPrice),
          unitCost: roundUnitCost(normalizedItems[index].unitCost),
          total: item.total,
        })),
        subtotal: totals.subtotal,
        discount: totals.discount,
        tax: totals.tax,
        total: totals.total,
        paymentMethod: input.paymentMethod,
        amountPaid: totals.amountPaid,
        stockMovementIds: movements.map((movement) => movement.data.id),
        createdAt: timestamp,
        idempotencyHash: hash,
      };
      const cashbookPosting = await postAccountEntryForTransaction(
        transaction, businessRef, uid, input.paymentMethod, totals.amountPaid, "in", "sale", input.id, timestamp,
        `Sale receipt ${input.invoiceNumber}`,
      );
      totals.items.forEach((_item, index) => {
        transaction.update(normalizedItems[index].productRef, {
          quantity: movements[index].data.newQuantity,
          updatedAt: timestamp,
          lastStockMovementId: movements[index].data.id,
        });
        transaction.create(movements[index].ref, movements[index].data);
      });
      if (customerRef && customerSnapshot?.exists) {
        const revision = Number.isSafeInteger(customerSnapshot.data()?.accountRevision) ? Number(customerSnapshot.data()?.accountRevision) : 0;
        transaction.update(customerRef, { accountRevision: revision + 1, lastTransactionAt: timestamp });
      }
      transaction.create(invoiceRef, { id: invoiceRef.id, type: "sale", invoiceNumber: input.invoiceNumber, transactionId: input.id, createdAt: timestamp });
      transaction.create(saleRef, { ...sale, ...(cashbookPosting ? { financialAccountId: cashbookPosting.accountId, financialEntryId: cashbookPosting.entryId } : {}) });
      if (notifySale) {
        const notificationRef = businessRef.collection("notifications").doc(`activity-sale-${input.id}`);
        transaction.create(notificationRef, {
          id: notificationRef.id, businessId: uid, type: "sale-recorded", severity: "success", deliveryQueued: false,
          title: "Sale recorded", message: `Invoice ${input.invoiceNumber} was recorded for ${formatNotificationMoney(totals.total, business.currency)}.`,
          createdAt: Timestamp.fromDate(new Date(timestamp)), isRead: false, actionView: "sales", entityType: "sale", entityId: input.id,
        });
      }
      appendAuditEvent(transaction, businessRef, uid, "sale.recorded", "sale", input.id, timestamp, { invoiceNumber: input.invoiceNumber, total: totals.total, amountPaid: totals.amountPaid });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return { ...sale, ...(cashbookPosting ? { financialAccountId: cashbookPosting.accountId, financialEntryId: cashbookPosting.entryId } : {}) };
    });
  } catch (error) { return callableError(error); }
});

/**
 * Record a supplier receipt with proportional discount allocation and moving
 * weighted-average cost. Product balances, purchase and movement rows commit
 * together, and retries cannot duplicate stock.
 */
export const recordPurchase = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const input = purchaseInput((request.data ?? {}) as Record<string, unknown>);
    const hash = requestHash(input);
    const businessRef = db.doc(`businesses/${uid}`);
    const purchaseRef = businessRef.collection("purchases").doc(input.id);
    const invoiceRef = businessRef.collection("invoiceIndex").doc(invoiceIndexId("purchase", input.invoiceNumber));
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, input.expectedCurrency);
      const [existingPurchase, invoiceLock, matchingInvoiceNumbers] = await Promise.all([
        transaction.get(purchaseRef),
        transaction.get(invoiceRef),
        transaction.get(businessRef.collection("purchases").where("invoiceNumber", "==", input.invoiceNumber).limit(1)),
      ]);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existingPurchase, hash, "purchase");
      if (retry) return retry;
      if (invoiceLock.exists || !matchingInvoiceNumbers.empty) {
        throw new HttpsError("already-exists", "That supplier invoice number has already been recorded.");
      }
      const userPreferencesSnapshot = await transaction.get(db.doc(`users/${uid}`));
      const notificationPreferences = userPreferencesSnapshot.data()?.businessPreferences?.notificationPreferences ?? {};
      const notifyPurchase = notificationPreferences.purchasesReceived === true;
      const supplierRef = input.supplierId ? businessRef.collection("suppliers").doc(input.supplierId) : undefined;
      const productRefs = input.items.map((item) => businessRef.collection("products").doc(item.productId));
      const reads = await Promise.all([
        ...(supplierRef ? [transaction.get(supplierRef)] : []),
        ...productRefs.map((reference) => transaction.get(reference)),
      ]);
      let readIndex = 0;
      let supplierSnapshot: FirebaseFirestore.DocumentSnapshot | undefined;
      if (supplierRef) {
        supplierSnapshot = reads[readIndex++];
        if (!supplierSnapshot.exists) throw new HttpsError("not-found", "The selected supplier does not exist in this business.");
      }
      const productSnapshots = reads.slice(readIndex);
      const normalizedItems = input.items.map((item, index) => {
        const snapshot = productSnapshots[index];
        if (!snapshot.exists) throw new HttpsError("not-found", `Product ${item.productId} no longer exists.`);
        const product = snapshot.data()!;
        if (product.isActive === false) throw new HttpsError("failed-precondition", `${product.name ?? "A product"} is archived and cannot receive a purchase.`);
        const unit = String(product.unit);
        return {
          productId: item.productId,
          productName: assertText(product.name, "Product name", 160)!,
          quantity: validateUnitQuantity(item.quantity, unit, `Purchase quantity for ${product.name}`),
          unitCost: roundUnitCost(finiteNumber(item.unitCost, "Purchase unit cost")),
          stock: validateUnitQuantity(Number(product.quantity), unit, `${product.name} stock`, true),
          currentAverageCost: roundUnitCost(finiteNumber(product.costPrice, "Stored average cost")),
          productRef: snapshot.ref,
        };
      });
      const totals = calculateTotals({ items: normalizedItems, priceField: "unitCost", discount: input.discount, taxRate: input.taxRate, amountPaid: input.amountPaid });
      if (input.paymentMethod !== "credit" && totals.amountPaid !== totals.total) {
        throw new HttpsError("failed-precondition", "A non-credit purchase must be paid in full.");
      }
      if (totals.amountPaid < totals.total && !input.supplierId) {
        throw new HttpsError("failed-precondition", "Select a supplier when recording an outstanding purchase balance.");
      }
      const allocatedCosts = allocatePurchaseDiscount(totals.items, totals.discount);
      const timestamp = new Date().toISOString();
      const movements = allocatedCosts.map((item, index) => {
        const normalized = normalizedItems[index];
        const movementRef = businessRef.collection("stockMovements").doc();
        return {
          ref: movementRef,
          data: {
            id: movementRef.id,
            businessId: uid,
            productId: item.productId,
            productName: normalized.productName,
            type: "purchase",
            quantity: item.quantity,
            previousQuantity: normalized.stock,
            newQuantity: roundQuantity(normalized.stock + item.quantity),
            unitCost: item.effectiveUnitCost,
            reference: input.invoiceNumber,
            referenceType: "purchase",
            referenceId: input.id,
            createdAt: timestamp,
            createdBy: uid,
          },
        };
      });
      const purchase = {
        id: input.id,
        businessId: uid,
        invoiceNumber: input.invoiceNumber,
        ...(input.supplierId ? { supplierId: input.supplierId } : {}),
        items: allocatedCosts.map((item, index) => ({
          productId: item.productId,
          productName: normalizedItems[index].productName,
          quantity: item.quantity,
          unitCost: roundUnitCost(item.unitCost),
          total: item.total,
          discountAllocated: item.discountAllocated,
          effectiveUnitCost: item.effectiveUnitCost,
        })),
        subtotal: totals.subtotal,
        discount: totals.discount,
        tax: totals.tax,
        total: totals.total,
        paymentMethod: input.paymentMethod,
        amountPaid: totals.amountPaid,
        stockMovementIds: movements.map((movement) => movement.data.id),
        createdAt: timestamp,
        idempotencyHash: hash,
      };
      const cashbookPosting = await postAccountEntryForTransaction(
        transaction, businessRef, uid, input.paymentMethod, totals.amountPaid, "out", "purchase", input.id, timestamp,
        `Supplier payment ${input.invoiceNumber}`,
      );
      allocatedCosts.forEach((item, index) => {
        const normalized = normalizedItems[index];
        const averageCost = calculateWeightedAverageCost({
          currentQuantity: normalized.stock,
          currentUnitCost: normalized.currentAverageCost,
          receivedQuantity: item.quantity,
          receivedUnitCost: item.effectiveUnitCost,
        });
        transaction.update(normalized.productRef, {
          quantity: movements[index].data.newQuantity,
          costPrice: averageCost,
          updatedAt: timestamp,
          lastStockMovementId: movements[index].data.id,
        });
        transaction.create(movements[index].ref, movements[index].data);
      });
      if (supplierRef && supplierSnapshot?.exists) {
        const revision = Number.isSafeInteger(supplierSnapshot.data()?.accountRevision) ? Number(supplierSnapshot.data()?.accountRevision) : 0;
        transaction.update(supplierRef, { accountRevision: revision + 1, lastTransactionAt: timestamp });
      }
      transaction.create(invoiceRef, { id: invoiceRef.id, type: "purchase", invoiceNumber: input.invoiceNumber, transactionId: input.id, createdAt: timestamp });
      transaction.create(purchaseRef, { ...purchase, ...(cashbookPosting ? { financialAccountId: cashbookPosting.accountId, financialEntryId: cashbookPosting.entryId } : {}) });
      if (notifyPurchase) {
        const notificationRef = businessRef.collection("notifications").doc(`activity-purchase-${input.id}`);
        transaction.create(notificationRef, {
          id: notificationRef.id, businessId: uid, type: "purchase-received", severity: "success", deliveryQueued: false,
          title: "Purchase received", message: `Supplier invoice ${input.invoiceNumber} was recorded for ${formatNotificationMoney(totals.total, business.currency)}.`,
          createdAt: Timestamp.fromDate(new Date(timestamp)), isRead: false, actionView: "purchases", entityType: "purchase", entityId: input.id,
        });
      }
      appendAuditEvent(transaction, businessRef, uid, "purchase.recorded", "purchase", input.id, timestamp, { invoiceNumber: input.invoiceNumber, total: totals.total, amountPaid: totals.amountPaid });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return { ...purchase, ...(cashbookPosting ? { financialAccountId: cashbookPosting.accountId, financialEntryId: cashbookPosting.entryId } : {}) };
    });
  } catch (error) { return callableError(error); }
});

/** Append an account payment only after a transactional balance re-check. */
export const recordAccountPayment = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Payment ID");
    const partyType = data.partyType;
    if (partyType !== "customer" && partyType !== "supplier") throw new HttpsError("invalid-argument", "Payment party type is invalid.");
    const partyId = assertId(data.partyId, "Payment party");
    const amount = validatePaymentAmount(data.amount);
    const paymentMethod = validatePaymentMethod(data.paymentMethod);
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const reference = assertText(data.reference, "Payment reference", 100, false);
    const note = assertText(data.note, "Payment note", 500, false);
    const payloadHash = requestHash({ id, partyType, partyId, amount, paymentMethod, expectedCurrency, reference, note });
    const businessRef = db.doc(`businesses/${uid}`);
    const paymentRef = businessRef.collection("payments").doc(id);
    const partyCollection = partyType === "customer" ? "customers" : "suppliers";
    const transactionCollection = partyType === "customer" ? "sales" : "purchases";
    const partyField = partyType === "customer" ? "customerId" : "supplierId";
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const existing = await transaction.get(paymentRef);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existing, payloadHash, "payment");
      if (retry) return retry;
      const partyRef = businessRef.collection(partyCollection).doc(partyId);
      const transactionsQuery = businessRef.collection(transactionCollection).where(partyField, "==", partyId);
      const priorPaymentsQuery = businessRef.collection("payments").where("partyId", "==", partyId);
      const creditNotesQuery = businessRef.collection("creditNotes").where("partyId", "==", partyId);
      const [party, transactions, priorPayments, priorCredits] = await Promise.all([
        transaction.get(partyRef),
        transaction.get(transactionsQuery),
        transaction.get(priorPaymentsQuery),
        transaction.get(creditNotesQuery),
      ]);
      if (!party.exists) throw new HttpsError("not-found", `The selected ${partyType} does not exist in this business.`);
      let allocations: Array<{ invoiceId: string; invoiceNumber: string; amount: number }>;
      try {
        allocations = allocatePaymentAcrossInvoices(
          transactions.docs.map((document) => ({ id: document.id, ...document.data() })),
          priorPayments.docs.map((document) => ({ id: document.id, ...document.data() })),
          partyType,
          partyId,
          amount,
          priorCredits.docs.map((document) => ({
            id: document.id,
            ...(document.data() as {
              partyType: "customer" | "supplier";
              partyId: string;
              invoiceId: string;
              amount: number;
              createdAt: string;
            }),
          })),
        );
      } catch (allocationError) {
        if (allocationError instanceof Error) {
          throw new HttpsError("failed-precondition", allocationError.message);
        }
        throw allocationError;
      }
      const timestamp = new Date().toISOString();
      const cashbookPosting = await postAccountEntryForTransaction(
        transaction, businessRef, uid, paymentMethod, amount, partyType === "customer" ? "in" : "out", "payment", id, timestamp,
        `${partyType === "customer" ? "Customer collection" : "Supplier payment"} ${reference || id}`,
      );
      const revision = Number.isSafeInteger(party.data()?.accountRevision) ? Number(party.data()?.accountRevision) : 0;
      const payment = {
        id,
        businessId: uid,
        partyType,
        partyId,
        amount,
        paymentMethod,
        allocations,
        allocationMethod: "oldest-first",
        ...(reference ? { reference } : {}),
        ...(note ? { note } : {}),
        createdAt: timestamp,
        createdBy: uid,
        idempotencyHash: payloadHash,
        ...(cashbookPosting ? { financialAccountId: cashbookPosting.accountId, financialEntryId: cashbookPosting.entryId } : {}),
      };
      transaction.update(partyRef, { accountRevision: revision + 1, lastPaymentAt: timestamp });
      transaction.create(paymentRef, payment);
      appendAuditEvent(transaction, businessRef, uid, "account-payment.recorded", "payment", id, timestamp, { partyType, amount, paymentMethod, allocationCount: allocations.length });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return payment;
    });
  } catch (error) { return callableError(error); }
});

/**
 * Treasury, reconciliation, returns, credit notes and append-only audit.
 * All writes are callable-only; browser clients are read-only for these records.
 */
export const createFinancialAccount = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Financial account ID");
    const name = assertText(data.name, "Account name", 100)!;
    const type = typeof data.type === "string" ? data.type : "";
    const paymentMethod = typeof data.paymentMethod === "string" ? data.paymentMethod : "";
    const openingBalance = roundMoney(finiteNumber(data.openingBalance, "Opening balance"));
    if (openingBalance < 0) throw new HttpsError("invalid-argument", "Opening balance cannot be negative.");
    const openingBalanceDate = assertText(data.openingBalanceDate, "Opening balance date", 40)!;
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!ACCOUNT_TYPES.has(type)) throw new HttpsError("invalid-argument", "Account type must be cash, M-Pesa or bank.");
    if (!ACCOUNT_PAYMENT_METHODS.has(paymentMethod)) throw new HttpsError("invalid-argument", "Choose cash, M-Pesa, card or other as the mapped payment method.");
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    if ((type === "cash" && paymentMethod !== "cash") || (type === "mpesa" && paymentMethod !== "mpesa") || (type === "bank" && !["card", "other"].includes(paymentMethod))) {
      throw new HttpsError("invalid-argument", "The account type and mapped payment method are inconsistent.");
    }
    if (!Number.isFinite(new Date(openingBalanceDate).getTime())) throw new HttpsError("invalid-argument", "Opening balance date is invalid.");
    const businessRef = db.doc(`businesses/${uid}`);
    const accountRef = businessRef.collection("financialAccounts").doc(id);
    const openingEntryRef = accountRef.collection("entries").doc(`opening_${id}`);
    const hash = requestHash({ id, name, type, paymentMethod, openingBalance, openingBalanceDate, expectedCurrency });
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const [existing, mappedAccounts] = await Promise.all([
        transaction.get(accountRef),
        transaction.get(businessRef.collection("financialAccounts").where("paymentMethod", "==", paymentMethod).where("isActive", "==", true).limit(2)),
      ]);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existing, hash, "financial account");
      if (retry) return retry;
      if (existing.exists) throw new HttpsError("already-exists", "This financial account ID already exists.");
      if (!mappedAccounts.empty) throw new HttpsError("already-exists", `An active account is already mapped to ${paymentMethod}. Edit or deactivate it before creating another.`);
      const timestamp = new Date().toISOString();
      const account = {
        id, businessId: uid, name, type, paymentMethod, currency: business.currency,
        openingBalance, openingBalanceDate, currentBalance: openingBalance,
        isActive: true, createdAt: timestamp, updatedAt: timestamp, idempotencyHash: hash,
      };
      transaction.create(accountRef, account);
      transaction.create(openingEntryRef, {
        id: openingEntryRef.id, businessId: uid, accountId: id, entryType: "opening-balance",
        sourceType: "opening-balance", sourceId: id, direction: "in", amount: openingBalance,
        signedAmount: openingBalance, description: "Opening balance", createdAt: openingBalanceDate,
        recordedAt: timestamp, reconciled: false,
      });
      appendAuditEvent(transaction, businessRef, uid, "financial-account.created", "financial-account", id, timestamp, { type, paymentMethod, openingBalance });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return account;
    });
  } catch (error) { return callableError(error); }
});

export const recordAccountEntry = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Entry ID");
    const accountId = assertId(data.accountId, "Financial account ID");
    const direction = data.direction;
    if (direction !== "in" && direction !== "out") throw new HttpsError("invalid-argument", "Entry direction must be money in or money out.");
    const entryType = typeof data.entryType === "string" ? data.entryType : "";
    if (!MANUAL_ENTRY_TYPES.has(entryType)) throw new HttpsError("invalid-argument", "Entry category is invalid.");
    const amount = roundMoney(finiteNumber(data.amount, "Entry amount", Number.MIN_VALUE));
    const description = assertText(data.description, "Description", 180)!;
    const reference = assertText(data.reference, "Reference", 100, false);
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const accountRef = businessRef.collection("financialAccounts").doc(accountId);
    const entryRef = accountRef.collection("entries").doc(id);
    const hash = requestHash({ id, accountId, direction, entryType, amount, description, reference, expectedCurrency });
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const [accountSnapshot, existing] = await Promise.all([transaction.get(accountRef), transaction.get(entryRef)]);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existing, hash, "financial entry");
      if (retry) return retry;
      if (!accountSnapshot.exists) throw new HttpsError("not-found", "Financial account not found.");
      const timestamp = new Date().toISOString();
      await postEntryToAccount(transaction, businessRef, uid, accountSnapshot, id, direction, amount, entryType, reference ? `${description} · ${reference}` : description, timestamp, "manual", id, hash);
      appendAuditEvent(transaction, businessRef, uid, "financial-entry.manual", "financial-entry", id, timestamp, { accountId, direction, amount, entryType });
      return { id, accountId, direction, amount, entryType, description, ...(reference ? { reference } : {}), createdAt: timestamp };
    });
  } catch (error) { return callableError(error); }
});

export const openCashSession = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Cash session ID");
    const accountId = assertId(data.accountId, "Cash account ID");
    const openingFloat = roundMoney(finiteNumber(data.openingFloat, "Opening cash float"));
    if (openingFloat < 0) throw new HttpsError("invalid-argument", "Opening cash float cannot be negative.");
    const note = assertText(data.note, "Opening note", 300, false);
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const accountRef = businessRef.collection("financialAccounts").doc(accountId);
    const sessionRef = businessRef.collection("cashSessions").doc(id);
    const hash = requestHash({ id, accountId, openingFloat, note, expectedCurrency });
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const [accountSnapshot, existing, openSessions] = await Promise.all([
        transaction.get(accountRef), transaction.get(sessionRef),
        transaction.get(businessRef.collection("cashSessions").where("accountId", "==", accountId).where("status", "==", "open").limit(1)),
      ]);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existing, hash, "cash session");
      if (retry) return retry;
      if (!accountSnapshot.exists || accountSnapshot.data()?.type !== "cash" || accountSnapshot.data()?.isActive !== true) {
        throw new HttpsError("failed-precondition", "Select an active cash account to open a drawer session.");
      }
      if (!openSessions.empty) throw new HttpsError("failed-precondition", "This cash drawer already has an open session.");
      const bookBalance = roundMoney(finiteNumber(Number(accountSnapshot.data()?.currentBalance ?? 0), "Cashbook balance"));
      if (Math.abs(openingFloat - bookBalance) > 0.01) {
        throw new HttpsError("failed-precondition", `Opening float must match the cashbook balance (${bookBalance.toFixed(2)}). Record a cash adjustment before opening the drawer.`);
      }
      const timestamp = new Date().toISOString();
      const session = { id, businessId: uid, accountId, openingFloat, status: "open", openedAt: timestamp, openedBy: uid, ...(note ? { openingNote: note } : {}), idempotencyHash: hash };
      transaction.create(sessionRef, session);
      appendAuditEvent(transaction, businessRef, uid, "cash-session.opened", "cash-session", id, timestamp, { accountId, openingFloat });
      return session;
    });
  } catch (error) { return callableError(error); }
});

export const closeCashSession = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Cash session ID");
    const closingCounted = roundMoney(finiteNumber(data.closingCounted, "Counted closing cash"));
    if (closingCounted < 0) throw new HttpsError("invalid-argument", "Counted closing cash cannot be negative.");
    const note = assertText(data.note, "Closing note", 300, false);
    const closeHash = requestHash({ id, closingCounted, note });
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const sessionRef = businessRef.collection("cashSessions").doc(id);
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const sessionSnapshot = await transaction.get(sessionRef);
      if (!sessionSnapshot.exists) throw new HttpsError("not-found", "Cash session not found.");
      const session = sessionSnapshot.data()!;
      if (session.status === "closed") {
        if (session.closeIdempotencyHash === closeHash) return session;
        throw new HttpsError("failed-precondition", "This cash session is already closed with a different count.");
      }
      if (session.status !== "open") throw new HttpsError("failed-precondition", "This cash session cannot be closed.");
      const accountRef = businessRef.collection("financialAccounts").doc(String(session.accountId));
      const [accountSnapshot, entries] = await Promise.all([
        transaction.get(accountRef),
        transaction.get(accountRef.collection("entries").where("cashSessionId", "==", id)),
      ]);
      if (!accountSnapshot.exists) throw new HttpsError("not-found", "Cash account not found.");
      const relevantEntries = entries.docs.map((document) => document.data());
      const totals = calculateCashSession({ openingFloat: Number(session.openingFloat), signedEntries: relevantEntries.map((entry) => ({ signedAmount: Number(entry.signedAmount ?? 0) })), closingCounted });
      const accountBookBalance = roundMoney(finiteNumber(Number(accountSnapshot.data()?.currentBalance ?? 0), "Cashbook balance"));
      if (Math.abs(accountBookBalance - totals.expectedClosing) > 0.01) {
        throw new HttpsError("failed-precondition", `Cashbook balance (${accountBookBalance.toFixed(2)}) does not agree with this session's expected cash (${totals.expectedClosing.toFixed(2)}). Review untagged movements before closing.`);
      }
      const timestamp = new Date().toISOString();
      let varianceEntryId: string | undefined;
      if (Math.abs(Number(totals.variance ?? 0)) > 0.009) {
        varianceEntryId = `cash_variance_${id}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
        await postEntryToAccount(
          transaction, businessRef, uid, accountSnapshot, varianceEntryId,
          Number(totals.variance) > 0 ? "in" : "out", Math.abs(Number(totals.variance)),
          "cash-over-short", `Cash over/short adjustment for session ${id}${note ? ` · ${note}` : ""}`,
          timestamp, "cash-session-variance", id, closeHash, undefined, { attachToOpenCashSession: false },
        );
      }
      const closed = {
        status: "closed", closedAt: timestamp, closedBy: uid,
        cashIn: totals.cashIn, cashOut: totals.cashOut, expectedClosing: totals.expectedClosing,
        closingCounted: totals.closingCounted, variance: totals.variance,
        ...(varianceEntryId ? { varianceEntryId } : {}),
        ...(note ? { closingNote: note } : {}),
        closeIdempotencyHash: closeHash,
      };
      transaction.update(sessionRef, closed);
      appendAuditEvent(transaction, businessRef, uid, "cash-session.closed", "cash-session", id, timestamp, {
        accountId: session.accountId, expectedClosing: totals.expectedClosing, closingCounted, variance: totals.variance,
      });
      return { id, ...session, ...closed };
    });
  } catch (error) { return callableError(error); }
});

export const importBankStatement = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Statement import ID");
    const accountId = assertId(data.accountId, "Financial account ID");
    const statementOpeningBalance = roundMoney(finiteNumber(data.statementOpeningBalance, "Statement opening balance"));
    const statementClosingBalance = roundMoney(finiteNumber(data.statementClosingBalance, "Statement closing balance"));
    if (statementOpeningBalance < 0 || statementClosingBalance < 0) throw new HttpsError("invalid-argument", "Statement balances cannot be negative.");
    if (!Array.isArray(data.lines) || data.lines.length < 1 || data.lines.length > 300) {
      throw new HttpsError("invalid-argument", "A statement import must contain between 1 and 300 lines.");
    }
    const lines = data.lines.map((value, index) => {
      if (!value || typeof value !== "object") throw new HttpsError("invalid-argument", `Statement line ${index + 1} is invalid.`);
      const line = value as Record<string, unknown>;
      const postedAt = assertText(line.postedAt, `Line ${index + 1} date`, 40)!;
      if (!Number.isFinite(new Date(postedAt).getTime())) throw new HttpsError("invalid-argument", `Statement line ${index + 1} date is invalid.`);
      const amount = roundMoney(finiteNumber(line.amount, `Line ${index + 1} amount`, Number.MIN_VALUE));
      const direction = line.direction;
      if (direction !== "in" && direction !== "out") throw new HttpsError("invalid-argument", `Statement line ${index + 1} direction is invalid.`);
      return {
        postedAt, amount, direction,
        description: assertText(line.description, `Line ${index + 1} description`, 180)!,
        externalReference: assertText(line.externalReference, `Line ${index + 1} reference`, 100, false),
      };
    });
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const accountRef = businessRef.collection("financialAccounts").doc(accountId);
    const importRef = businessRef.collection("statementImports").doc(id);
    const signedMovement = lines.reduce((sum, line) => sum + (line.direction === "in" ? line.amount : -line.amount), 0);
    const calculatedClosingBalance = roundMoney(statementOpeningBalance + signedMovement);
    const closingVariance = roundMoney(statementClosingBalance - calculatedClosingBalance);
    const periodStart = lines.reduce((earliest, line) => new Date(line.postedAt).getTime() < new Date(earliest).getTime() ? line.postedAt : earliest, lines[0].postedAt);
    const periodEnd = lines.reduce((latest, line) => new Date(line.postedAt).getTime() > new Date(latest).getTime() ? line.postedAt : latest, lines[0].postedAt);
    const hash = requestHash({ id, accountId, lines, statementOpeningBalance, statementClosingBalance, expectedCurrency });
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const [accountSnapshot, existing] = await Promise.all([transaction.get(accountRef), transaction.get(importRef)]);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existing, hash, "statement import");
      if (retry) return retry;
      if (!accountSnapshot.exists || accountSnapshot.data()?.isActive !== true) throw new HttpsError("not-found", "Active financial account not found.");
      if (!["bank", "mpesa"].includes(String(accountSnapshot.data()?.type))) throw new HttpsError("failed-precondition", "Statement imports are supported for bank and M-Pesa accounts, not physical cash drawers.");
      const timestamp = new Date().toISOString();
      const method = String(accountSnapshot.data()?.paymentMethod ?? "");
      const lineIds: string[] = [];
      lines.forEach((line, index) => {
        const lineId = `stmt_${id}_${index + 1}`.slice(0, 128);
        lineIds.push(lineId);
        const lineRef = businessRef.collection("bankStatementLines").doc(lineId);
        transaction.create(lineRef, {
          id: lineId, businessId: uid, accountId, importId: id,
          ...line, paymentMethod: method, status: "unmatched", importedAt: timestamp,
        });
      });
      const statementImport = { id, businessId: uid, accountId, lineCount: lines.length, lineIds, periodStart, periodEnd, statementOpeningBalance, statementClosingBalance, calculatedClosingBalance, closingVariance, reconciliationStatus: "pending", importedAt: timestamp, idempotencyHash: hash };
      transaction.create(importRef, statementImport);
      appendAuditEvent(transaction, businessRef, uid, "statement.imported", "statement-import", id, timestamp, { accountId, lineCount: lines.length, closingVariance });
      return statementImport;
    });
  } catch (error) { return callableError(error); }
});

export const matchStatementLine = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const lineId = assertId(data.lineId, "Statement line ID");
    const sourceType = typeof data.sourceType === "string" ? data.sourceType : "";
    if (!["sale", "purchase", "payment", "expense", "sales-return", "purchase-return", "manual"].includes(sourceType)) throw new HttpsError("invalid-argument", "Statement source type is invalid.");
    const sourceId = assertId(data.sourceId, "Source transaction ID");
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const lineRef = businessRef.collection("bankStatementLines").doc(lineId);
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const lineSnapshot = await transaction.get(lineRef);
      if (!lineSnapshot.exists) throw new HttpsError("not-found", "Statement line not found.");
      const line = lineSnapshot.data()!;
      if (line.status === "matched" && line.matchedSourceType === sourceType && line.matchedSourceId === sourceId) {
        return { id: lineId, status: "matched", sourceType, sourceId };
      }
      if (line.status !== "unmatched") throw new HttpsError("failed-precondition", "Only unmatched statement lines can be matched.");
      const accountRef = businessRef.collection("financialAccounts").doc(String(line.accountId));
      let sourceRef: FirebaseFirestore.DocumentReference;
      if (sourceType === "manual") sourceRef = accountRef.collection("entries").doc(sourceId);
      else {
        const sourceCollection = sourceType === "payment" ? "payments"
          : sourceType === "expense" ? "expenses"
          : sourceType === "sales-return" ? "salesReturns"
          : sourceType === "purchase-return" ? "purchaseReturns"
          : `${sourceType}s`;
        sourceRef = businessRef.collection(sourceCollection).doc(sourceId);
      }
      const [accountSnapshot, sourceSnapshot, duplicateMatches] = await Promise.all([
        transaction.get(accountRef), transaction.get(sourceRef),
        transaction.get(businessRef.collection("bankStatementLines").where("matchedSourceKey", "==", `${sourceType}:${sourceId}`).limit(1)),
      ]);
      if (!accountSnapshot.exists || !sourceSnapshot.exists) throw new HttpsError("not-found", "The selected account or source transaction no longer exists.");
      if (!duplicateMatches.empty) throw new HttpsError("already-exists", "This transaction is already matched to another statement line.");
      const source = sourceSnapshot.data()!;
      let expectedAmount = 0;
      let direction: "in" | "out" = "in";
      let paymentMethod = String(accountSnapshot.data()?.paymentMethod ?? "");
      if (sourceType === "sale") { expectedAmount = Number(source.amountPaid ?? 0); direction = "in"; paymentMethod = String(source.paymentMethod ?? ""); }
      else if (sourceType === "purchase") { expectedAmount = Number(source.amountPaid ?? 0); direction = "out"; paymentMethod = String(source.paymentMethod ?? ""); }
      else if (sourceType === "payment") { expectedAmount = Number(source.amount); direction = source.partyType === "customer" ? "in" : "out"; paymentMethod = String(source.paymentMethod ?? ""); }
      else if (sourceType === "expense") { expectedAmount = Number(source.amount); direction = "out"; paymentMethod = String(source.paymentMethod ?? ""); }
      else if (sourceType === "sales-return") { expectedAmount = Number(source.refundAmount ?? 0); direction = "out"; paymentMethod = String(source.refundMethod ?? ""); }
      else if (sourceType === "purchase-return") { expectedAmount = Number(source.refundAmount ?? 0); direction = "in"; paymentMethod = String(source.refundMethod ?? ""); }
      else { expectedAmount = Number(source.amount); direction = source.direction === "in" ? "in" : "out"; }
      if (expectedAmount <= 0 || !Number.isFinite(expectedAmount)) throw new HttpsError("failed-precondition", "The selected source has no posted cash movement to reconcile.");
      try {
        const sourceDate = sourceType === "expense" && typeof source.date === "string"
          ? new Date(`${source.date}T12:00:00+03:00`).toISOString()
          : source.createdAt ?? source.date;
        validateStatementMatch(line, { amount: expectedAmount, direction, paymentMethod, createdAt: sourceDate });
      } catch (error) {
        throw new HttpsError("failed-precondition", error instanceof Error ? error.message : "Statement line does not match this transaction.");
      }
      const timestamp = new Date().toISOString();
      const matchedSourceKey = `${sourceType}:${sourceId}`;
      if (sourceType === "manual") {
        if (String(source.accountId) !== String(line.accountId)) throw new HttpsError("failed-precondition", "The manual ledger entry belongs to a different financial account.");
        transaction.update(sourceRef, { reconciled: true, reconciledAt: timestamp, statementLineId: lineId });
      } else {
        const existingAccountId = typeof source.financialAccountId === "string" ? source.financialAccountId : "";
        if (existingAccountId && existingAccountId !== String(line.accountId)) {
          throw new HttpsError("failed-precondition", "This transaction is already posted to a different financial account.");
        }
        if (source.financialEntryId) {
          const entryRef = accountRef.collection("entries").doc(String(source.financialEntryId));
          const entrySnapshot = await transaction.get(entryRef);
          if (!entrySnapshot.exists) throw new HttpsError("failed-precondition", "The transaction references a missing cashbook entry. Resolve the ledger inconsistency before matching.");
          const ledgerEntry = entrySnapshot.data()!;
          if (String(ledgerEntry.accountId) !== String(line.accountId) || String(ledgerEntry.sourceType) !== sourceType || String(ledgerEntry.sourceId) !== sourceId || String(ledgerEntry.direction) !== direction || Math.abs(Number(ledgerEntry.amount) - expectedAmount) > 0.01) {
            throw new HttpsError("failed-precondition", "The cashbook entry does not agree with its source transaction. Resolve the ledger inconsistency before matching.");
          }
          transaction.update(entryRef, { reconciled: true, reconciledAt: timestamp, statementLineId: lineId });
        } else {
          const posted = await postAccountEntryForTransaction(
            transaction, businessRef, uid, paymentMethod, expectedAmount, direction, sourceType, sourceId, timestamp,
            `Reconciled ${sourceType} ${String(source.invoiceNumber ?? sourceId)}`, lineId,
            { attachToOpenCashSession: false, effectiveAt: String(line.postedAt) },
          );
          if (!posted || posted.accountId !== String(line.accountId)) {
            throw new HttpsError("failed-precondition", "Could not backfill this transaction into the selected financial account. Check its payment-method mapping.");
          }
          transaction.update(sourceRef, { financialAccountId: posted.accountId, financialEntryId: posted.entryId });
        }
      }
      transaction.update(lineRef, { status: "matched", matchedSourceType: sourceType, matchedSourceId: sourceId, matchedSourceKey, matchedAt: timestamp, matchedBy: uid });
      appendAuditEvent(transaction, businessRef, uid, "statement-line.matched", "statement-line", lineId, timestamp, { sourceType, sourceId, amount: line.amount, accountId: line.accountId });
      return { id: lineId, status: "matched", sourceType, sourceId };
    });
  } catch (error) { return callableError(error); }
});

export const excludeStatementLine = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const lineId = assertId(data.lineId, "Statement line ID");
    const reason = assertText(data.reason, "Exclusion reason", 240)!;
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const lineRef = businessRef.collection("bankStatementLines").doc(lineId);
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const lineSnapshot = await transaction.get(lineRef);
      if (!lineSnapshot.exists) throw new HttpsError("not-found", "Statement line not found.");
      const line = lineSnapshot.data()!;
      if (line.status === "excluded" && line.exclusionReason === reason) return { id: lineId, status: "excluded" };
      if (line.status !== "unmatched") throw new HttpsError("failed-precondition", "Only unmatched statement lines can be excluded.");
      const timestamp = new Date().toISOString();
      transaction.update(lineRef, { status: "excluded", exclusionReason: reason, excludedAt: timestamp, excludedBy: uid });
      appendAuditEvent(transaction, businessRef, uid, "statement-line.excluded", "statement-line", lineId, timestamp, { reason });
      return { id: lineId, status: "excluded" };
    });
  } catch (error) { return callableError(error); }
});

export const recordStatementAdjustment = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const lineId = assertId(data.lineId, "Statement line ID");
    const reason = assertText(data.reason, "Adjustment explanation", 240)!;
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const lineRef = businessRef.collection("bankStatementLines").doc(lineId);
    const entryId = `statement_adjustment_${lineId}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
    const entryRefForHash = entryId;
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const lineSnapshot = await transaction.get(lineRef);
      if (!lineSnapshot.exists) throw new HttpsError("not-found", "Statement line not found.");
      const line = lineSnapshot.data()!;
      if (line.status === "matched" && line.matchedSourceType === "statement-adjustment" && line.matchedSourceId === entryRefForHash) {
        return { id: entryRefForHash, lineId, status: "matched" };
      }
      if (line.status !== "unmatched") throw new HttpsError("failed-precondition", "Only unmatched statement lines can be recorded as adjustments.");
      const accountRef = businessRef.collection("financialAccounts").doc(String(line.accountId));
      const accountSnapshot = await transaction.get(accountRef);
      if (!accountSnapshot.exists || accountSnapshot.data()?.isActive !== true) throw new HttpsError("not-found", "Active financial account not found.");
      const timestamp = new Date().toISOString();
      const hash = requestHash({ lineId, reason, amount: Number(line.amount), direction: line.direction, accountId: line.accountId });
      await postEntryToAccount(transaction, businessRef, uid, accountSnapshot, entryId, line.direction === "in" ? "in" : "out", Number(line.amount), "statement-adjustment", reason, timestamp, "statement-adjustment", lineId, hash, lineId, { attachToOpenCashSession: false, effectiveAt: String(line.postedAt) });
      transaction.update(lineRef, { status: "matched", matchedSourceType: "statement-adjustment", matchedSourceId: entryId, matchedSourceKey: `statement-adjustment:${entryId}`, matchedAt: timestamp, matchedBy: uid, adjustmentReason: reason });
      appendAuditEvent(transaction, businessRef, uid, "statement-line.adjusted", "statement-line", lineId, timestamp, { accountId: line.accountId, amount: line.amount, direction: line.direction, reason });
      return { id: entryId, lineId, status: "matched" };
    });
  } catch (error) { return callableError(error); }
});

export const finalizeStatementReconciliation = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const importId = assertId(data.importId, "Statement import ID");
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const importRef = businessRef.collection("statementImports").doc(importId);
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const importSnapshot = await transaction.get(importRef);
      if (!importSnapshot.exists) throw new HttpsError("not-found", "Statement import not found.");
      const statementImport = importSnapshot.data()!;
      if (statementImport.finalizedAt) {
        return {
          id: importId,
          reconciliationStatus: statementImport.reconciliationStatus,
          bookClosingBalance: statementImport.bookClosingBalance,
          reconciliationVariance: statementImport.reconciliationVariance,
          unmatchedLineCount: statementImport.unmatchedLineCount ?? 0,
          excludedLineCount: statementImport.excludedLineCount ?? 0,
          finalizedAt: statementImport.finalizedAt,
          finalizedBy: statementImport.finalizedBy,
        };
      }
      const lineIds = Array.isArray(statementImport.lineIds) ? statementImport.lineIds.map(String) : [];
      if (!lineIds.length || lineIds.length !== Number(statementImport.lineCount)) throw new HttpsError("failed-precondition", "Statement import is missing one or more saved statement lines.");
      const lineRefs = lineIds.map((lineId: string) => businessRef.collection("bankStatementLines").doc(lineId));
      const lineSnapshots = await Promise.all(lineRefs.map((ref: FirebaseFirestore.DocumentReference) => transaction.get(ref)));
      if (lineSnapshots.some((snapshot) => !snapshot.exists)) throw new HttpsError("failed-precondition", "A saved statement line is missing.");
      const lines = lineSnapshots.map((snapshot) => snapshot.data()!);
      const unmatched = lines.filter((line) => line.status === "unmatched").length;
      if (unmatched > 0) throw new HttpsError("failed-precondition", `Resolve all ${unmatched} unmatched statement line(s) before finalizing.`);
      const excluded = lines.filter((line) => line.status === "excluded").length;
      const accountRef = businessRef.collection("financialAccounts").doc(String(statementImport.accountId));
      const [accountSnapshot, entries] = await Promise.all([
        transaction.get(accountRef),
        transaction.get(accountRef.collection("entries")),
      ]);
      if (!accountSnapshot.exists) throw new HttpsError("not-found", "Financial account not found.");
      const periodEnd = String(statementImport.periodEnd ?? lines.reduce((latest, line) => String(line.postedAt) > latest ? String(line.postedAt) : latest, ""));
      if (!Number.isFinite(new Date(periodEnd).getTime())) throw new HttpsError("failed-precondition", "Statement period end is invalid.");
      let reconciliation;
      try {
        reconciliation = calculateStatementReconciliation({
          statementClosingBalance: Number(statementImport.statementClosingBalance),
          periodEnd,
          entries: entries.docs.map((document) => document.data()),
          arithmeticVariance: Number(statementImport.closingVariance ?? 0),
          excludedLineCount: excluded,
          unmatchedLineCount: unmatched,
        });
      } catch (error) {
        throw new HttpsError("failed-precondition", error instanceof Error ? error.message : "Statement reconciliation could not be calculated.");
      }
      const { bookClosingBalance, reconciliationVariance, status } = reconciliation;
      const timestamp = new Date().toISOString();
      const result = {
        reconciliationStatus: status,
        bookClosingBalance,
        reconciliationVariance,
        unmatchedLineCount: 0,
        excludedLineCount: excluded,
        finalizedAt: timestamp,
        finalizedBy: uid,
      };
      transaction.update(importRef, result);
      appendAuditEvent(transaction, businessRef, uid, "statement.reconciliation.finalized", "statement-import", importId, timestamp, {
        accountId: statementImport.accountId, status, statementClosingBalance: statementImport.statementClosingBalance,
        bookClosingBalance, reconciliationVariance, excludedLineCount: excluded,
      });
      return { id: importId, ...result };
    });
  } catch (error) { return callableError(error); }
});

export const recordExpense = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Expense ID");
    const amount = roundMoney(finiteNumber(data.amount, "Expense amount", Number.MIN_VALUE));
    const merchant = assertText(data.merchant, "Expense merchant", 120)!;
    const category = assertText(data.category, "Expense category", 80)!;
    const date = assertText(data.date, "Expense date", 40)!;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpsError("invalid-argument", "Expense date must be a valid local calendar date.");
    const expenseEffectiveAt = new Date(`${date}T12:00:00+03:00`).toISOString();
    if (nairobiCalendarDate(expenseEffectiveAt) !== date) throw new HttpsError("invalid-argument", "Expense date is invalid.");
    const paymentMethod = data.paymentMethod === undefined ? undefined : validatePaymentMethod(data.paymentMethod);
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const expenseRef = businessRef.collection("expenses").doc(id);
    const hash = requestHash({ id, amount, merchant, category, date, paymentMethod, expectedCurrency });
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const existing = await transaction.get(expenseRef);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existing, hash, "expense");
      if (retry) return retry;
      if (existing.exists) throw new HttpsError("already-exists", "This expense ID is already in use.");
      const timestamp = new Date().toISOString();
      const isCurrentBusinessDay = nairobiCalendarDate(timestamp) === date;
      if (paymentMethod === "cash" && !isCurrentBusinessDay) {
        const cashAccounts = await transaction.get(
          businessRef.collection("financialAccounts").where("paymentMethod", "==", "cash").where("isActive", "==", true).limit(2),
        );
        if (cashAccounts.size > 1) throw new HttpsError("failed-precondition", "More than one active cash account is configured.");
        if (!cashAccounts.empty) {
          const openSessions = await transaction.get(
            businessRef.collection("cashSessions").where("accountId", "==", cashAccounts.docs[0].id).where("status", "==", "open").limit(1),
          );
          if (!openSessions.empty) {
            throw new HttpsError("failed-precondition", "Close the active cash drawer before recording a backdated cash expense. This keeps the physical shift count accurate.");
          }
        }
      }
      const posting = paymentMethod && paymentMethod !== "credit"
        ? await postAccountEntryForTransaction(
          transaction, businessRef, uid, paymentMethod, amount, "out", "expense", id, timestamp,
          `Expense: ${merchant}`, undefined,
          { effectiveAt: expenseEffectiveAt, attachToOpenCashSession: isCurrentBusinessDay },
        )
        : null;
      const expense = { id, businessId: uid, amount, merchant, category, date, ...(paymentMethod ? { paymentMethod } : {}), ...(posting ? { financialAccountId: posting.accountId, financialEntryId: posting.entryId } : {}), createdAt: timestamp, createdBy: uid, idempotencyHash: hash };
      transaction.create(expenseRef, expense);
      appendAuditEvent(transaction, businessRef, uid, "expense.recorded", "expense", id, timestamp, { amount, category, paymentMethod: paymentMethod ?? "unassigned" });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return expense;
    });
  } catch (error) { return callableError(error); }
});

export const updateExpenseRecord = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Expense ID");
    const amount = roundMoney(finiteNumber(data.amount, "Expense amount", Number.MIN_VALUE));
    const merchant = assertText(data.merchant, "Expense merchant", 120)!;
    const category = assertText(data.category, "Expense category", 80)!;
    const date = assertText(data.date, "Expense date", 40)!;
    const paymentMethod = data.paymentMethod === undefined ? undefined : validatePaymentMethod(data.paymentMethod);
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const expenseRef = businessRef.collection("expenses").doc(id);
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const existing = await transaction.get(expenseRef);
      if (!existing.exists || existing.data()?.voided === true) throw new HttpsError("not-found", "Active expense not found.");
      if (existing.data()?.financialEntryId) throw new HttpsError("failed-precondition", "This expense has a cashbook posting and cannot be edited. Void it and record a corrected replacement so the audit trail remains intact.");
      const timestamp = new Date().toISOString();
      const updated = { id, businessId: uid, amount, merchant, category, date, ...(paymentMethod ? { paymentMethod } : {}), createdAt: existing.data()?.createdAt ?? timestamp, updatedAt: timestamp, createdBy: existing.data()?.createdBy ?? uid, updatedBy: uid };
      transaction.update(expenseRef, updated);
      appendAuditEvent(transaction, businessRef, uid, "expense.updated", "expense", id, timestamp, { amount, category });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return updated;
    });
  } catch (error) { return callableError(error); }
});

export const voidExpenseRecord = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Expense ID");
    const reason = assertText(data.reason ?? "Voided by owner", "Void reason", 240)!;
    const businessRef = db.doc(`businesses/${uid}`);
    const expenseRef = businessRef.collection("expenses").doc(id);
    return await db.runTransaction(async (transaction) => {
      await requireOwnedActiveBusiness(transaction, businessRef, uid);
      const existing = await transaction.get(expenseRef);
      if (!existing.exists) throw new HttpsError("not-found", "Expense not found.");
      const expense = existing.data()!;
      if (expense.voided === true) return { id, voided: true };
      const timestamp = new Date().toISOString();
      if (expense.financialAccountId && expense.financialEntryId) {
        const accountRef = businessRef.collection("financialAccounts").doc(String(expense.financialAccountId));
        const reversalId = `void_expense_${id}`.slice(0, 128);
        const [accountSnapshot, originalEntry, reversalEntry] = await Promise.all([
          transaction.get(accountRef), transaction.get(accountRef.collection("entries").doc(String(expense.financialEntryId))),
          transaction.get(accountRef.collection("entries").doc(reversalId)),
        ]);
        if (!accountSnapshot.exists || !originalEntry.exists) throw new HttpsError("failed-precondition", "The original cashbook entry is missing; reconcile the expense before voiding it.");
        if (!reversalEntry.exists) {
          const original = originalEntry.data()!;
          const originalDirection = original.direction === "in" ? "in" : "out";
          await postEntryToAccount(transaction, businessRef, uid, accountSnapshot, reversalId,
            originalDirection === "out" ? "in" : "out", Number(original.amount), "expense-void-reversal",
            `Reversal of expense ${id}`, timestamp, "expense-void", id);
        }
      }
      transaction.update(expenseRef, { voided: true, voidedAt: timestamp, voidedBy: uid, voidReason: reason });
      appendAuditEvent(transaction, businessRef, uid, "expense.voided", "expense", id, timestamp, { reason, amount: Number(expense.amount) });
      return { id, voided: true };
    });
  } catch (error) { return callableError(error); }
});

export const recordSalesReturn = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Sales return ID");
    const saleId = assertId(data.saleId, "Sale ID");
    const reason = assertText(data.reason, "Return reason", 300)!;
    const refundAmountInput = roundMoney(finiteNumber(data.refundAmount ?? 0, "Refund amount"));
    const refundMethod = data.refundMethod === undefined || data.refundMethod === "credit-note" ? "credit-note" : validatePaymentMethod(data.refundMethod);
    if (refundMethod === "credit") throw new HttpsError("invalid-argument", "Choose a refund method or credit note.");
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 100) throw new HttpsError("invalid-argument", "Select at least one returned item.");
    const items = data.items.map((raw, index) => {
      if (!raw || typeof raw !== "object") throw new HttpsError("invalid-argument", `Return item ${index + 1} is invalid.`);
      const item = raw as Record<string, unknown>;
      return { productId: assertId(item.productId, `Return item ${index + 1} product`), quantity: finiteNumber(item.quantity, `Return item ${index + 1} quantity`, Number.MIN_VALUE, 1_000_000_000) };
    });
    const hash = requestHash({ id, saleId, reason, refundAmountInput, refundMethod, expectedCurrency, items });
    const businessRef = db.doc(`businesses/${uid}`);
    const returnRef = businessRef.collection("salesReturns").doc(id);
    const saleRef = businessRef.collection("sales").doc(saleId);
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const [saleSnapshot, existing, priorReturns] = await Promise.all([
        transaction.get(saleRef), transaction.get(returnRef),
        transaction.get(businessRef.collection("salesReturns").where("saleId", "==", saleId)),
      ]);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existing, hash, "sales return");
      if (retry) return retry;
      if (!saleSnapshot.exists) throw new HttpsError("not-found", "Original sale not found.");
      const sale = saleSnapshot.data()!;
      if (sale.reversedAt) throw new HttpsError("failed-precondition", "This invoice has already been reversed and cannot accept more returns.");
      const priorByProduct = new Map<string, number>();
      const priorReturnItems: Array<{ productId: string; quantity: number }> = [];
      let priorRefunds = 0;
      let priorCredits = 0;
      for (const document of priorReturns.docs) {
        const value = document.data();
        priorRefunds += Number(value.refundAmount ?? 0);
        priorCredits += Number(value.creditNoteAmount ?? 0);
        for (const item of Array.isArray(value.items) ? value.items : []) {
          const previousItem = { productId: String(item.productId), quantity: Number(item.quantity) };
          priorReturnItems.push(previousItem);
          priorByProduct.set(previousItem.productId, (priorByProduct.get(previousItem.productId) ?? 0) + previousItem.quantity);
        }
      }
      const invoiceItems = Array.isArray(sale.items) ? sale.items : [];
      const productRefs = items.map((item) => businessRef.collection("products").doc(item.productId));
      const productSnapshots = await Promise.all(productRefs.map((reference) => transaction.get(reference)));
      const returnItems = items.map((item, index) => {
        const original = invoiceItems.find((line: Record<string, unknown>) => line.productId === item.productId);
        if (!original) throw new HttpsError("invalid-argument", `Product ${item.productId} is not on this invoice.`);
        if (!productSnapshots[index].exists) throw new HttpsError("not-found", `Product ${String(original.productName)} no longer exists.`);
        const unit = String(productSnapshots[index].data()?.unit ?? "pcs");
        const quantity = validateUnitQuantity(item.quantity, unit, `Return quantity for ${String(original.productName)}`);
        if (quantity + (priorByProduct.get(item.productId) ?? 0) > Number(original.quantity) + 0.0000001) throw new HttpsError("failed-precondition", `Return quantity exceeds the unreturned quantity for ${original.productName}.`);
        return { productId: item.productId, productName: String(original.productName), quantity, unitPrice: Number(original.unitPrice), unitCost: Number(original.unitCost ?? 0), total: roundMoney(quantity * Number(original.unitPrice)) };
      });
      let returnBreakdown: ReturnType<typeof calculateReturnBreakdown>;
      try {
        returnBreakdown = calculateReturnBreakdown(
          sale as unknown as { items: Array<Record<string, unknown>>; discount?: number; tax?: number },
          returnItems,
          priorReturnItems,
        );
      } catch (error) {
        throw new HttpsError("failed-precondition", error instanceof Error ? error.message : "Sales return value could not be calculated.");
      }
      const amount = returnBreakdown.totalAmount;
      const costOfGoodsReturned = roundMoney(returnItems.reduce((sum, item) => sum + item.quantity * Number(item.unitCost || 0), 0));
      const paymentRecords = await transaction.get(businessRef.collection("payments").where("partyType", "==", "customer").where("partyId", "==", String(sale.customerId ?? "")));
      const allocatedCollections = paymentRecords.docs.reduce((sum, document) => sum + (Array.isArray(document.data().allocations) ? document.data().allocations.filter((allocation: Record<string, unknown>) => allocation.invoiceId === saleId).reduce((sub: number, allocation: Record<string, unknown>) => sub + Number(allocation.amount), 0) : 0), 0);
      const totalPaid = Number(sale.amountPaid ?? 0) + allocatedCollections;
      const outstanding = Math.max(0, Number(sale.total) - totalPaid - priorCredits);
      const refundable = Math.max(0, totalPaid - priorRefunds);
      let settlement;
      try { settlement = splitReturnCredit({ returnAmount: amount, outstandingBalance: outstanding, refundablePaidBalance: refundable, requestedRefundAmount: refundAmountInput }); }
      catch (error) { throw new HttpsError("failed-precondition", error instanceof Error ? error.message : "Return settlement is invalid."); }
      if (settlement.refundAmount > 0 && refundMethod === "credit-note") throw new HttpsError("invalid-argument", "A refund amount requires a cash, M-Pesa, card or other payment method.");
      if (settlement.creditNoteAmount > 0 && !sale.customerId) throw new HttpsError("failed-precondition", "A walk-in sale has no customer account for a credit note. Refund the full amount instead.");
      const timestamp = new Date().toISOString();
      const refundPosting = settlement.refundAmount > 0
        ? await postAccountEntryForTransaction(transaction, businessRef, uid, refundMethod, settlement.refundAmount, "out", "sales-return", id, timestamp, `Customer refund for ${sale.invoiceNumber}`)
        : null;
      if (settlement.refundAmount > 0 && !refundPosting) throw new HttpsError("failed-precondition", `Create an active ${refundMethod} financial account before recording this refund.`);
      const movementIds: string[] = [];
      returnItems.forEach((item, index) => {
        const productSnapshot = productSnapshots[index];
        if (!productSnapshot.exists) throw new HttpsError("not-found", `Product ${item.productName} no longer exists.`);
        const product = productSnapshot.data()!;
        const unit = String(product.unit);
        const quantity = validateUnitQuantity(item.quantity, unit, `Return quantity for ${item.productName}`);
        const current = validateUnitQuantity(Number(product.quantity), unit, `Current stock for ${item.productName}`, true);
        const next = roundQuantity(current + quantity);
        const returnUnitCost = roundUnitCost(Number(invoiceItems.find((line: Record<string, unknown>) => line.productId === item.productId)?.unitCost ?? product.costPrice));
        const newAverage = calculateWeightedAverageCost({ currentQuantity: current, currentUnitCost: Number(product.costPrice), receivedQuantity: quantity, receivedUnitCost: returnUnitCost });
        const movementRef = businessRef.collection("stockMovements").doc();
        movementIds.push(movementRef.id);
        transaction.update(productRefs[index], { quantity: next, costPrice: newAverage, updatedAt: timestamp, lastStockMovementId: movementRef.id });
        transaction.create(movementRef, { id: movementRef.id, businessId: uid, productId: item.productId, productName: item.productName, type: "return", quantity, previousQuantity: current, newQuantity: next, unitCost: returnUnitCost, reference: `Return ${id}`, referenceType: "sale", referenceId: saleId, createdAt: timestamp, createdBy: uid });
      });
      const returnRecord = { id, businessId: uid, saleId, invoiceNumber: sale.invoiceNumber, ...(sale.customerId ? { customerId: sale.customerId } : {}), items: returnItems, returnAmount: amount, returnNetAmount: returnBreakdown.netAmount, returnTaxAmount: returnBreakdown.taxAmount, costOfGoodsReturned, refundAmount: settlement.refundAmount, refundMethod: settlement.refundAmount > 0 ? refundMethod : "credit-note", creditNoteAmount: settlement.creditNoteAmount, reason, stockMovementIds: movementIds, ...(refundPosting ? { financialAccountId: refundPosting.accountId, financialEntryId: refundPosting.entryId } : {}), createdAt: timestamp, createdBy: uid, idempotencyHash: hash };
      transaction.create(returnRef, returnRecord);
      if (settlement.creditNoteAmount > 0 && sale.customerId) {
        const creditRef = businessRef.collection("creditNotes").doc(`sales_${id}`);
        transaction.create(creditRef, { id: creditRef.id, businessId: uid, partyType: "customer", partyId: sale.customerId, invoiceId: saleId, invoiceNumber: sale.invoiceNumber, returnId: id, amount: settlement.creditNoteAmount, noteType: "sales-return", createdAt: timestamp, createdBy: uid });
      }
      appendAuditEvent(transaction, businessRef, uid, "sales-return.recorded", "sales-return", id, timestamp, { saleId, returnAmount: amount, refundAmount: settlement.refundAmount, creditNoteAmount: settlement.creditNoteAmount, itemCount: returnItems.length });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return returnRecord;
    });
  } catch (error) { return callableError(error); }
});

export const recordPurchaseReturn = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const id = assertId(data.id, "Purchase return ID");
    const purchaseId = assertId(data.purchaseId, "Purchase ID");
    const reason = assertText(data.reason, "Return reason", 300)!;
    const refundAmountInput = roundMoney(finiteNumber(data.refundAmount ?? 0, "Supplier refund amount"));
    const refundMethod = data.refundMethod === undefined || data.refundMethod === "credit-note" ? "credit-note" : validatePaymentMethod(data.refundMethod);
    if (refundMethod === "credit") throw new HttpsError("invalid-argument", "Choose a refund method or credit note.");
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 100) throw new HttpsError("invalid-argument", "Select at least one returned item.");
    const items = data.items.map((raw, index) => {
      if (!raw || typeof raw !== "object") throw new HttpsError("invalid-argument", `Return item ${index + 1} is invalid.`);
      const item = raw as Record<string, unknown>;
      return { productId: assertId(item.productId, `Return item ${index + 1} product`), quantity: finiteNumber(item.quantity, `Return item ${index + 1} quantity`, Number.MIN_VALUE, 1_000_000_000) };
    });
    const hash = requestHash({ id, purchaseId, reason, refundAmountInput, refundMethod, expectedCurrency, items });
    const businessRef = db.doc(`businesses/${uid}`);
    const returnRef = businessRef.collection("purchaseReturns").doc(id);
    const purchaseRef = businessRef.collection("purchases").doc(purchaseId);
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const [purchaseSnapshot, existing, priorReturns] = await Promise.all([
        transaction.get(purchaseRef), transaction.get(returnRef),
        transaction.get(businessRef.collection("purchaseReturns").where("purchaseId", "==", purchaseId)),
      ]);
      const retry = ensureIdempotentRecord<Record<string, unknown>>(existing, hash, "purchase return");
      if (retry) return retry;
      if (!purchaseSnapshot.exists) throw new HttpsError("not-found", "Original purchase not found.");
      const purchase = purchaseSnapshot.data()!;
      if (purchase.reversedAt) throw new HttpsError("failed-precondition", "This invoice has already been reversed and cannot accept more returns.");
      const priorByProduct = new Map<string, number>();
      const priorReturnItems: Array<{ productId: string; quantity: number }> = [];
      let priorRefunds = 0;
      let priorCredits = 0;
      for (const document of priorReturns.docs) {
        const value = document.data();
        priorRefunds += Number(value.refundAmount ?? 0);
        priorCredits += Number(value.creditNoteAmount ?? 0);
        for (const item of Array.isArray(value.items) ? value.items : []) {
          const previousItem = { productId: String(item.productId), quantity: Number(item.quantity) };
          priorReturnItems.push(previousItem);
          priorByProduct.set(previousItem.productId, (priorByProduct.get(previousItem.productId) ?? 0) + previousItem.quantity);
        }
      }
      const invoiceItems = Array.isArray(purchase.items) ? purchase.items : [];
      const returnItems = items.map((item) => {
        const original = invoiceItems.find((line: Record<string, unknown>) => line.productId === item.productId);
        if (!original) throw new HttpsError("invalid-argument", `Product ${item.productId} is not on this supplier invoice.`);
        return { productId: item.productId, productName: String(original.productName), quantity: item.quantity, unitPrice: Number(original.unitCost), unitCost: Number(original.effectiveUnitCost ?? original.unitCost), total: roundMoney(item.quantity * Number(original.unitCost)) };
      });
      let returnBreakdown: ReturnType<typeof calculateReturnBreakdown>;
      try {
        returnBreakdown = calculateReturnBreakdown(
          purchase as unknown as { items: Array<Record<string, unknown>>; discount?: number; tax?: number },
          returnItems,
          priorReturnItems,
        );
      } catch (error) {
        throw new HttpsError("failed-precondition", error instanceof Error ? error.message : "Purchase return value could not be calculated.");
      }
      const amount = returnBreakdown.totalAmount;
      for (const item of returnItems) {
        const original = invoiceItems.find((line: Record<string, unknown>) => line.productId === item.productId);
        if (item.quantity + (priorByProduct.get(item.productId) ?? 0) > Number(original.quantity) + 0.0000001) throw new HttpsError("failed-precondition", `Return quantity exceeds the unreturned quantity for ${item.productName}.`);
      }
      const paymentsSnapshot = purchase.supplierId
        ? await transaction.get(businessRef.collection("payments").where("partyType", "==", "supplier").where("partyId", "==", String(purchase.supplierId)))
        : { docs: [] as FirebaseFirestore.QueryDocumentSnapshot[] };
      const allocatedPayments = paymentsSnapshot.docs.reduce((sum, document) => sum + (Array.isArray(document.data().allocations) ? document.data().allocations.filter((allocation: Record<string, unknown>) => allocation.invoiceId === purchaseId).reduce((sub: number, allocation: Record<string, unknown>) => sub + Number(allocation.amount), 0) : 0), 0);
      const totalPaid = Number(purchase.amountPaid ?? 0) + allocatedPayments;
      const outstanding = Math.max(0, Number(purchase.total) - totalPaid - priorCredits);
      const refundable = Math.max(0, totalPaid - priorRefunds);
      let settlement;
      try { settlement = splitReturnCredit({ returnAmount: amount, outstandingBalance: outstanding, refundablePaidBalance: refundable, requestedRefundAmount: refundAmountInput }); }
      catch (error) { throw new HttpsError("failed-precondition", error instanceof Error ? error.message : "Return settlement is invalid."); }
      if (settlement.refundAmount > 0 && refundMethod === "credit-note") throw new HttpsError("invalid-argument", "A supplier refund amount requires a cash, M-Pesa, card or other payment method.");
      if (settlement.creditNoteAmount > 0 && !purchase.supplierId) throw new HttpsError("failed-precondition", "This purchase has no supplier account for a credit note. Request the full refund instead.");
      const productRefs = returnItems.map((item) => businessRef.collection("products").doc(item.productId));
      const productSnapshots = await Promise.all(productRefs.map((reference) => transaction.get(reference)));
      const timestamp = new Date().toISOString();
      const refundPosting = settlement.refundAmount > 0
        ? await postAccountEntryForTransaction(transaction, businessRef, uid, refundMethod, settlement.refundAmount, "in", "purchase-return", id, timestamp, `Supplier refund for ${purchase.invoiceNumber}`)
        : null;
      if (settlement.refundAmount > 0 && !refundPosting) throw new HttpsError("failed-precondition", `Create an active ${refundMethod} financial account before recording this refund.`);
      const movementIds: string[] = [];
      returnItems.forEach((item, index) => {
        const productSnapshot = productSnapshots[index];
        if (!productSnapshot.exists) throw new HttpsError("not-found", `Product ${item.productName} no longer exists.`);
        const product = productSnapshot.data()!;
        const unit = String(product.unit);
        const quantity = validateUnitQuantity(item.quantity, unit, `Return quantity for ${item.productName}`);
        const current = validateUnitQuantity(Number(product.quantity), unit, `Current stock for ${item.productName}`, true);
        if (quantity > current) throw new HttpsError("failed-precondition", `There is not enough current stock to return ${quantity} ${unit} of ${item.productName}.`);
        const next = roundQuantity(current - quantity);
        const movementRef = businessRef.collection("stockMovements").doc();
        movementIds.push(movementRef.id);
        const averageCost = roundUnitCost(Number(product.costPrice));
        transaction.update(productRefs[index], { quantity: next, updatedAt: timestamp, lastStockMovementId: movementRef.id });
        transaction.create(movementRef, { id: movementRef.id, businessId: uid, productId: item.productId, productName: item.productName, type: "return", quantity: -quantity, previousQuantity: current, newQuantity: next, unitCost: averageCost, reference: `Supplier return ${id}`, referenceType: "purchase", referenceId: purchaseId, note: reason, createdAt: timestamp, createdBy: uid });
      });
      const returnRecord = { id, businessId: uid, purchaseId, invoiceNumber: purchase.invoiceNumber, ...(purchase.supplierId ? { supplierId: purchase.supplierId } : {}), items: returnItems, returnAmount: amount, returnNetAmount: returnBreakdown.netAmount, returnTaxAmount: returnBreakdown.taxAmount, refundAmount: settlement.refundAmount, refundMethod: settlement.refundAmount > 0 ? refundMethod : "credit-note", creditNoteAmount: settlement.creditNoteAmount, reason, stockMovementIds: movementIds, ...(refundPosting ? { financialAccountId: refundPosting.accountId, financialEntryId: refundPosting.entryId } : {}), createdAt: timestamp, createdBy: uid, idempotencyHash: hash };
      transaction.create(returnRef, returnRecord);
      if (settlement.creditNoteAmount > 0 && purchase.supplierId) {
        const creditRef = businessRef.collection("creditNotes").doc(`purchase_${id}`);
        transaction.create(creditRef, { id: creditRef.id, businessId: uid, partyType: "supplier", partyId: purchase.supplierId, invoiceId: purchaseId, invoiceNumber: purchase.invoiceNumber, returnId: id, amount: settlement.creditNoteAmount, noteType: "purchase-return", createdAt: timestamp, createdBy: uid });
      }
      appendAuditEvent(transaction, businessRef, uid, "purchase-return.recorded", "purchase-return", id, timestamp, { purchaseId, returnAmount: amount, refundAmount: settlement.refundAmount, creditNoteAmount: settlement.creditNoteAmount, itemCount: returnItems.length });
      lockWorkspaceCurrency(transaction, businessRef, business);
      return returnRecord;
    });
  } catch (error) { return callableError(error); }
});

export const reverseInvoice = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  try {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const invoiceType = data.invoiceType;
    if (invoiceType !== "sale" && invoiceType !== "purchase") throw new HttpsError("invalid-argument", "Invoice type must be sale or purchase.");
    const invoiceId = assertId(data.invoiceId, "Invoice ID");
    const reason = assertText(data.reason, "Reversal reason", 300)!;
    const expectedCurrency = typeof data.expectedCurrency === "string" ? data.expectedCurrency : "";
    if (!SUPPORTED_CURRENCIES.has(expectedCurrency)) throw new HttpsError("invalid-argument", "Expected workspace currency is required.");
    const businessRef = db.doc(`businesses/${uid}`);
    const collectionName = invoiceType === "sale" ? "sales" : "purchases";
    const ref = businessRef.collection(collectionName).doc(invoiceId);
    return await db.runTransaction(async (transaction) => {
      const business = await requireOwnedActiveBusiness(transaction, businessRef, uid);
      assertExpectedCurrency(business, expectedCurrency);
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new HttpsError("not-found", "Invoice not found.");
      const invoice = snapshot.data()!;
      if (invoice.reversedAt) {
        if (invoice.reversalReason === reason) return { invoiceId, invoiceType, reversedAt: invoice.reversedAt };
        throw new HttpsError("failed-precondition", "This invoice has already been reversed with a different reason.");
      }
      const returnCollection = invoiceType === "sale" ? "salesReturns" : "purchaseReturns";
      const priorReturns = await transaction.get(businessRef.collection(returnCollection).where(invoiceType === "sale" ? "saleId" : "purchaseId", "==", invoiceId));
      const returnedQty = new Map<string, number>();
      for (const document of priorReturns.docs) for (const item of (document.data().items ?? [])) returnedQty.set(String(item.productId), (returnedQty.get(String(item.productId)) ?? 0) + Number(item.quantity));
      const remainder = (invoice.items ?? []).map((item: Record<string, unknown>) => ({ productId: String(item.productId), quantity: Math.max(0, Number(item.quantity) - (returnedQty.get(String(item.productId)) ?? 0)) })).filter((item: { productId: string; quantity: number }) => item.quantity > 0);
      if (remainder.length) throw new HttpsError("failed-precondition", "This invoice still has unreturned items. Record a return for every remaining item before marking the invoice fully reversed.");
      const timestamp = new Date().toISOString();
      transaction.update(ref, { reversedAt: timestamp, reversedBy: uid, reversalReason: reason });
      appendAuditEvent(transaction, businessRef, uid, "invoice.reversed", "invoice", invoiceId, timestamp, { invoiceType, reason });
      return { invoiceId, invoiceType, reversedAt: timestamp };
    });
  } catch (error) { return callableError(error); }
});


const DEFAULT_NOTIFICATION_PREFERENCES: Record<string, boolean> = {
  lowStock: true,
  outOfStock: true,
  salesRecorded: false,
  purchasesReceived: false,
  paymentDue: true,
  budgetThreshold: true,
  subscriptionExpiry: true,
  businessInsights: true,
  unusualExpenses: true,
  cashflowWarnings: true,
  grossMarginWarnings: true,
  dailySummary: false,
  deliveryEmailEnabled: false,
  deliveryPushEnabled: false,
};

function formatNotificationMoney(value: number, currency: unknown): string {
  const code = typeof currency === "string" && SUPPORTED_CURRENCIES.has(currency) ? currency : "KES";
  try { return new Intl.NumberFormat("en-KE", { style: "currency", currency: code, maximumFractionDigits: 2 }).format(value); }
  catch { return `${code} ${value.toFixed(2)}`; }
}

function readNotificationPreferences(userData: FirebaseFirestore.DocumentData | undefined): Record<string, unknown> {
  const value = userData?.businessPreferences?.notificationPreferences;
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function notificationPreferenceEnabled(preferences: Record<string, unknown>, key: string): boolean {
  return typeof preferences[key] === "boolean" ? preferences[key] as boolean : DEFAULT_NOTIFICATION_PREFERENCES[key] === true;
}

function localWeekKey(value: Date): string {
  const dateKey = nairobiCalendarDate(value);
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - daysSinceMonday);
  return date.toISOString().slice(0, 10);
}

async function runWithConcurrency<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      await worker(items[index]);
    }
  });
  await Promise.all(workers);
}

async function transitionBusinessAlert(
  businessRef: FirebaseFirestore.DocumentReference,
  alertKey: string,
  active: boolean,
  notification?: { type: string; severity: string; title: string; message: string; actionView: string; entityType?: string; entityId?: string },
  periodKey?: string,
): Promise<boolean> {
  const stateId = createHash("sha256").update(alertKey).digest("hex").slice(0, 40);
  const stateRef = businessRef.collection("alertStates").doc(stateId);
  let created = false;
  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(stateRef);
    const state = existing.data() ?? {};
    if (!active) {
      if (existing.exists && state.active === true) {
        transaction.set(stateRef, { alertKey, active: false, updatedAt: Timestamp.now() }, { merge: true });
      }
      return;
    }
    const shouldNotify = shouldNotifyForAlertState(state, active, periodKey);
    if (!shouldNotify && state.active === true) return;
    transaction.set(stateRef, {
      alertKey,
      active: true,
      updatedAt: Timestamp.now(),
      ...(shouldNotify && periodKey ? { lastTriggeredPeriod: periodKey } : {}),
    }, { merge: true });
    if (!shouldNotify || !notification) return;
    const notificationRef = businessRef.collection("notifications").doc();
    transaction.create(notificationRef, {
      id: notificationRef.id,
      businessId: businessRef.id,
      ...notification,
      ...(notification.entityType ? { entityType: notification.entityType } : {}),
      ...(notification.entityId ? { entityId: notification.entityId } : {}),
      sourceKey: alertKey,
      createdAt: Timestamp.now(),
      isRead: false,
    });
    created = true;
  });
  return created;
}

function snapshotRecords(snapshot: FirebaseFirestore.QuerySnapshot): Array<Record<string, unknown>> {
  return snapshot.docs.map((document) => ({ ...document.data(), id: document.id }));
}

async function processBusinessAlerts(businessId: string, now = new Date()): Promise<number> {
  const businessRef = db.doc(`businesses/${businessId}`);
  const [businessSnapshot, userSnapshot] = await Promise.all([
    businessRef.get(), db.doc(`users/${businessId}`).get(),
  ]);
  if (!businessSnapshot.exists) return 0;
  const business = businessSnapshot.data()!;
  if (business.id !== businessId || business.ownerId !== businessId) {
    logger.warn("Notification scan skipped for an unverified business owner", { businessId });
    return 0;
  }
  const preferences = readNotificationPreferences(userSnapshot.data());
  const nowMs = now.getTime();
  const businessCollections = ["products", "sales", "purchases", "payments", "creditNotes", "expenses", "salesReturns", "financialAccounts"];
  const [snapshots, alertStateSnapshot] = await Promise.all([
    Promise.all(businessCollections.map((name) => businessRef.collection(name).get())),
    businessRef.collection("alertStates").get(),
  ]);
  const records = Object.fromEntries(businessCollections.map((name, index) => [name, snapshotRecords(snapshots[index])])) as Record<string, Array<Record<string, unknown>>>;
  const currency = business.currency;
  const accountEntries = (await Promise.all(records.financialAccounts.map(async (account) => {
    const accountId = String(account.id ?? "");
    if (!accountId) return [];
    const entrySnapshot = await businessRef.collection("financialAccounts").doc(accountId).collection("entries").get();
    return snapshotRecords(entrySnapshot).map((entry) => ({ ...entry, accountId }));
  }))).flat();
  let createdCount = 0;
  const tasks: Array<() => Promise<void>> = [];
  const liveAlertKeys = new Set<string>();
  const track = (promise: Promise<boolean>) => promise.then((created) => { if (created) createdCount += 1; });

  // Inventory alerts are transition-based: one notification per low-stock
  // episode, re-armed only after the product returns above its reorder point.
  for (const product of records.products) {
    const productId = String(product.id ?? "");
    if (!productId) continue;
    const eligible = product.isActive !== false;
    liveAlertKeys.add(`stock-out:${productId}`);
    liveAlertKeys.add(`low-stock:${productId}`);
    const quantity = Number(product.quantity);
    const reorderLevel = Number(product.reorderLevel ?? 0);
    const out = Number.isFinite(quantity) && quantity <= 0;
    const low = Number.isFinite(quantity) && quantity > 0 && Number.isFinite(reorderLevel) && quantity <= reorderLevel;
    const name = String(product.name ?? "Product");
    tasks.push(() => track(transitionBusinessAlert(businessRef, `stock-out:${productId}`,
      eligible && notificationPreferenceEnabled(preferences, "outOfStock") && out,
      { type: "stock-out", severity: "critical", title: "Product out of stock", message: `${name} has no available stock. Replenish it or review its active status.`, actionView: "stock", entityType: "product", entityId: productId })));
    tasks.push(() => track(transitionBusinessAlert(businessRef, `low-stock:${productId}`,
      eligible && notificationPreferenceEnabled(preferences, "lowStock") && low,
      { type: "low-stock", severity: "warning", title: "Low stock reminder", message: `${name} has ${quantity} ${String(product.unit ?? "units")} remaining against a reorder level of ${reorderLevel}.`, actionView: "stock", entityType: "product", entityId: productId })));
  }

  const overdueAfterDaysRaw = Number(preferences.invoiceOverdueDays);
  const overdueAfterDays = [7, 14, 30, 60].includes(overdueAfterDaysRaw) ? overdueAfterDaysRaw : 30;
  const payments = records.payments;
  const credits = records.creditNotes;
  // Include settled invoices when reconciling alert state. Otherwise an
  // invoice that becomes fully paid would disappear from the balance helper
  // and its alert would never be re-armed if the invoice were later reopened.
  const overdueRows = [
    ...calculateInvoiceBalancesForAlerts(records.sales, payments, "customer", credits, nowMs, true).map((row) => ({ ...row, partyType: "customer" })),
    ...calculateInvoiceBalancesForAlerts(records.purchases, payments, "supplier", credits, nowMs, true).map((row) => ({ ...row, partyType: "supplier" })),
  ];
  for (const invoice of overdueRows) {
    const invoiceId = String(invoice.invoiceId);
    const partyType = invoice.partyType;
    const dueAt = invoiceDueTimestamp(invoice, overdueAfterDays);
    const overdue = Number(invoice.balance) > 0.000001 && Number.isFinite(dueAt) && nowMs > dueAt;
    const daysOverdue = overdue ? Math.max(1, Math.floor((nowMs - dueAt) / DAY_MS)) : 0;
    const customerInvoice = partyType === "customer";
    const key = `${customerInvoice ? "customer-invoice" : "supplier-bill"}:${invoiceId}`;
    liveAlertKeys.add(key);
    const active = notificationPreferenceEnabled(preferences, "paymentDue") && overdue;
    tasks.push(() => track(transitionBusinessAlert(businessRef, key, active,
      { type: customerInvoice ? "overdue-invoice" : "unpaid-bill", severity: daysOverdue >= 60 ? "critical" : "warning",
        title: customerInvoice ? "Customer invoice overdue" : "Supplier bill overdue",
        message: `${customerInvoice ? "Invoice" : "Supplier bill"} ${invoice.invoiceNumber} has ${formatNotificationMoney(invoice.balance, currency)} outstanding and is ${daysOverdue} day${daysOverdue === 1 ? "" : "s"} overdue.`,
        actionView: "accounting", entityType: customerInvoice ? "sale" : "purchase", entityId: invoiceId })));
  }

  const budget = Number(business.monthlyBudget ?? 0);
  const budgetAlerts = evaluateBudgetThresholds(records.expenses, budget, nowMs);
  const monthKey = nairobiCalendarDate(now).slice(0, 7);
  for (const threshold of [80, 100]) {
    const candidate = budgetAlerts.find((item) => item.threshold === threshold);
    const active = notificationPreferenceEnabled(preferences, "budgetThreshold") && Boolean(candidate);
    tasks.push(() => track(transitionBusinessAlert(businessRef, `budget:${monthKey}:${threshold}`, active,
      candidate ? { type: "budget-threshold", severity: threshold >= 100 ? "critical" : "warning",
        title: threshold >= 100 ? "Monthly budget reached" : "Monthly budget at 80%",
        message: `Recorded expenses are ${candidate.percentage.toFixed(1)}% of your monthly budget (${formatNotificationMoney(candidate.usage, currency)} of ${formatNotificationMoney(candidate.budget, currency)}).`,
        actionView: "budget", entityType: "budget", entityId: monthKey } : undefined,
      monthKey)));
  }

  const subscriptionSignals = evaluateSubscriptionExpiry((business.subscription ?? {}) as Record<string, unknown>, nowMs);
  const currentEnd = (business.subscription?.status === "trialing" ? business.subscription?.trialEndsAt : business.subscription?.currentPeriodEnd);
  const subscriptionEndKey = Number.isFinite(toMillis(currentEnd)) ? String(toMillis(currentEnd)) : "status";
  for (const signal of subscriptionSignals) {
    liveAlertKeys.add(signal.key);
    const enabled = notificationPreferenceEnabled(preferences, "subscriptionExpiry");
    const active = enabled;
    const title = signal.kind === "expired" || signal.kind === "status" ? "Subscription needs attention" : `Subscription expires in ${signal.threshold} day${signal.threshold === 1 ? "" : "s"}`;
    const message = signal.kind === "expired" || signal.kind === "status"
      ? `Your ${String(business.subscription?.planId ?? "business")} subscription is ${String(signal.status ?? "expired")}. Review your subscription to keep business operations available.`
      : `Your ${String(business.subscription?.planId ?? "trial")} subscription ends in ${signal.daysRemaining} day${signal.daysRemaining === 1 ? "" : "s"}. Review renewal options before access is paused.`;
    tasks.push(() => track(transitionBusinessAlert(businessRef, signal.key, active,
      { type: "subscription-expiry", severity: signal.kind === "warning" ? "warning" : "critical", title, message, actionView: "subscriptions", entityType: "subscription", entityId: subscriptionEndKey },
      signal.key)));
  }

  const trend = compareSalesPeriods(records.sales, records.salesReturns, nowMs);
  const weekKey = localWeekKey(now);
  const hasTrendInsight = trend.direction === "down" || trend.direction === "up";
  tasks.push(() => track(transitionBusinessAlert(businessRef, "business-insight:sales-trend", notificationPreferenceEnabled(preferences, "businessInsights") && hasTrendInsight,
    hasTrendInsight ? { type: "business-insight", severity: trend.direction === "down" ? "warning" : "success",
      title: trend.direction === "down" ? "Sales trend needs attention" : "Sales are trending up",
      message: `Net sales over the last 7 days are ${Math.abs(trend.changePercent ?? 0).toFixed(1)}% ${trend.direction === "down" ? "lower" : "higher"} than the previous 7 days (${formatNotificationMoney(trend.current, currency)} versus ${formatNotificationMoney(trend.previous, currency)}). ${trend.direction === "down" ? "Review top customer and product movements, stock availability and recent discounts before increasing spend." : "Check stock cover and collection rates so higher demand converts into collected cash without weakening margins."}`,
      actionView: "reports", entityType: "report", entityId: "sales-trend" } : undefined,
    weekKey)));

  // P5C: explainable, rule-based financial insights. Each insight is tied to
  // source records and includes a concrete next action; no opaque AI claim is
  // presented as an accounting fact.
  const unusualExpenses = evaluateUnusualExpenses(records.expenses, nowMs);
  for (const signal of unusualExpenses) {
    const key = `financial-insight:unusual-expense:${signal.expenseId}`;
    liveAlertKeys.add(key);
    tasks.push(() => track(transitionBusinessAlert(businessRef, key,
      notificationPreferenceEnabled(preferences, "unusualExpenses"),
      { type: "expense-anomaly", severity: "warning", title: "Expense is unusually high",
        message: `${signal.category} expense ${formatNotificationMoney(signal.amount, currency)} is ${signal.ratio.toFixed(1)}× its recent category median of ${formatNotificationMoney(signal.baselineMedian, currency)} (based on ${signal.sampleSize} comparable records). Review the receipt, coding and approval before treating it as normal recurring spend.`,
        actionView: "expenses", entityType: "expense", entityId: signal.expenseId })));
  }

  const cashflow = evaluateCashflowWarning(records.financialAccounts, accountEntries, nowMs, { currency: String(currency ?? "") });
  const cashflowKey = "financial-insight:cashflow-runway";
  liveAlertKeys.add(cashflowKey);
  tasks.push(() => track(transitionBusinessAlert(businessRef, cashflowKey,
    notificationPreferenceEnabled(preferences, "cashflowWarnings") && Boolean(cashflow),
    cashflow ? { type: "cashflow-warning", severity: cashflow.severity, title: cashflow.negativeBalance ? "Cash position is negative" : "Cash runway is getting tight",
      message: cashflow.negativeBalance
        ? `Active cash, M-Pesa and bank accounts have a combined negative balance of ${formatNotificationMoney(cashflow.liquidity, currency)}. Check unreconciled entries and urgent expected receipts before committing further payments.`
        : `At the recent ${cashflow.historyDays}-day net outflow rate, available liquidity of ${formatNotificationMoney(cashflow.liquidity, currency)} represents about ${cashflow.runwayDays?.toFixed(1) ?? "0"} days of cover. Review upcoming supplier payments, follow up overdue receivables and defer non-essential spending where possible.`,
      actionView: "treasury", entityType: "cashflow", entityId: "runway" } : undefined)));

  const marginTrend = evaluateGrossMarginTrend(records.sales, records.salesReturns, nowMs);
  const marginKey = "financial-insight:gross-margin-decline";
  liveAlertKeys.add(marginKey);
  tasks.push(() => track(transitionBusinessAlert(businessRef, marginKey,
    notificationPreferenceEnabled(preferences, "grossMarginWarnings") && Boolean(marginTrend),
    marginTrend ? { type: "gross-margin-warning", severity: "warning", title: "Gross margin has declined",
      message: `Gross margin over the last ${marginTrend.periodDays} days is ${marginTrend.currentMargin.toFixed(1)}%, down ${Math.abs(marginTrend.changePoints).toFixed(1)} percentage points from the preceding period (${marginTrend.previousMargin.toFixed(1)}%). Review discounting, supplier unit costs and product mix before changing prices.`,
      actionView: "reports", entityType: "report", entityId: "gross-margin" } : undefined)));

  // Optional daily digest for the previous Nairobi business day.
  const dailyKey = nairobiCalendarDate(new Date(nowMs - DAY_MS));
  const occurredOnDay = (record: Record<string, unknown>) => {
    const timestamp = toMillis(record.createdAt);
    return Number.isFinite(timestamp) && nairobiCalendarDate(new Date(timestamp)) === dailyKey;
  };
  const previousDaySales = records.sales.filter((sale) => !sale.reversedAt && occurredOnDay(sale));
  const previousDayPurchases = records.purchases.filter((purchase) => !purchase.reversedAt && occurredOnDay(purchase));
  const previousDayExpenses = records.expenses.filter((expense) => expense.voided !== true && expense.date === dailyKey);
  const dailySales = previousDaySales.reduce((sum, sale) => sum + Number(sale.total ?? 0), 0);
  const dailyPurchases = previousDayPurchases.reduce((sum, purchase) => sum + Number(purchase.total ?? 0), 0);
  const dailyExpenses = previousDayExpenses.reduce((sum, expense) => sum + Number(expense.amount ?? 0), 0);
  const dailySummaryActive = notificationPreferenceEnabled(preferences, "dailySummary");
  tasks.push(() => track(transitionBusinessAlert(businessRef, "daily-summary", dailySummaryActive,
    { type: "daily-summary", severity: "info", title: `Business summary · ${dailyKey}`,
      message: `Yesterday: ${previousDaySales.length} sale(s) totalling ${formatNotificationMoney(dailySales, currency)}, purchases ${formatNotificationMoney(dailyPurchases, currency)}, and expenses ${formatNotificationMoney(dailyExpenses, currency)}.`,
      actionView: "dashboard" }, dailyKey)));

  // Clear alert episodes whose source records were settled, reversed, removed
  // or whose subscription milestone/status is no longer current.
  for (const stateDocument of alertStateSnapshot.docs) {
    const alertKey = stateDocument.data().alertKey;
    if (typeof alertKey !== "string") continue;
    const managedKey = alertKey.startsWith("stock-out:")
      || alertKey.startsWith("low-stock:")
      || alertKey.startsWith("customer-invoice:")
      || alertKey.startsWith("supplier-bill:")
      || alertKey.startsWith("subscription-expiry:")
      || alertKey.startsWith("subscription-expired:")
      || alertKey.startsWith("subscription-status:")
      || alertKey.startsWith("financial-insight:unusual-expense:")
      || alertKey === "financial-insight:cashflow-runway"
      || alertKey === "financial-insight:gross-margin-decline";
    if (managedKey && !liveAlertKeys.has(alertKey)) {
      tasks.push(() => track(transitionBusinessAlert(businessRef, alertKey, false)));
    }
  }

  await runWithConcurrency(tasks.map((task) => task), 8, (task) => task());
  return createdCount;
}

export const refreshBusinessAlerts = onCall({ region: REGION, timeoutSeconds: 120, memory: "512MiB" }, async (request) => {
  const uid = requireUid(request);
  const businessSnapshot = await db.doc(`businesses/${uid}`).get();
  const business = businessSnapshot.data();
  if (!businessSnapshot.exists || business?.id !== uid || business?.ownerId !== uid) {
    throw new HttpsError("permission-denied", "This account does not own the business workspace.");
  }
  try {
    // Prevent repeated manual refreshes from repeatedly scanning the full
    // transaction history. Scheduled checks remain unaffected.
    const refreshGuardRef = businessSnapshot.ref.collection("alertStates").doc("manual-refresh");
    await db.runTransaction(async (transaction) => {
      const current = await transaction.get(refreshGuardRef);
      const lastRun = toMillis(current.data()?.lastRunAt);
      if (Number.isFinite(lastRun) && Date.now() - lastRun < 30_000) {
        throw new HttpsError("resource-exhausted", "Business alerts were refreshed recently. Wait a few seconds before checking again.");
      }
      transaction.set(refreshGuardRef, { lastRunAt: Timestamp.now(), updatedAt: Timestamp.now() }, { merge: true });
    });
    const createdCount = await processBusinessAlerts(uid);
    return { createdCount, checkedAt: Timestamp.now().toDate().toISOString() };
  } catch (error) { return callableError(error); }
});

/* Scheduled execution moved to src/app/api/cron/business-alerts and cron-job.org. */

// ---------------------------------------------------------------------------
// P5D — durable email and web-push delivery
// ---------------------------------------------------------------------------

type DeliveryChannel = "email" | "push";
type DeliveryState = Record<string, unknown> & {
  status: string;
  attempts: number;
  nextAttemptAt?: FirebaseFirestore.Timestamp | null;
  leaseUntil?: FirebaseFirestore.Timestamp | null;
};

function deliveryChannelState(status: string, extra: Record<string, unknown> = {}): DeliveryState {
  return { status, attempts: 0, nextAttemptAt: status === "pending" ? Timestamp.now() : null, leaseUntil: null, ...extra };
}

function deliveryActionUrl(): string | undefined {
  const value = String(process.env.FINAI_APP_URL ?? "").trim();
  return /^https:\/\//i.test(value) ? `${value.replace(/\/+$/, "")}/dashboard` : undefined;
}

async function initializeNotificationDelivery(businessId: string, notificationId: string, force = false) {
  const businessRef = db.doc(`businesses/${businessId}`);
  const notificationRef = businessRef.collection("notifications").doc(notificationId);
  const deliveryRef = businessRef.collection("notificationDeliveries").doc(notificationId);
  const [businessSnapshot, notificationSnapshot, userSnapshot, existingDelivery] = await Promise.all([
    businessRef.get(), notificationRef.get(), db.doc(`users/${businessId}`).get(), deliveryRef.get(),
  ]);
  if (!businessSnapshot.exists || businessSnapshot.data()?.id !== businessId || businessSnapshot.data()?.ownerId !== businessId) {
    throw new HttpsError("permission-denied", "The business workspace owner could not be verified.");
  }
  if (!notificationSnapshot.exists) throw new HttpsError("not-found", "The notification no longer exists.");
  if (existingDelivery.exists && !force) return { businessRef, notificationRef, deliveryRef, delivery: existingDelivery.data()! };

  const preferences = readNotificationPreferences(userSnapshot.data());
  const emailEnabled = preferences.deliveryEmailEnabled === true;
  const pushEnabled = preferences.deliveryPushEnabled === true;
  const fromAddress = String(process.env.FINAI_NOTIFICATION_FROM_EMAIL ?? "").trim();
  let apiKey = "";
  try { apiKey = RESEND_API_KEY.value(); } catch { apiKey = ""; }

  let recipient = "";
  let recipientVerified = false;
  if (emailEnabled) {
    try {
      const authUser = await getAdminAuth().getUser(businessId);
      recipient = String(authUser.email ?? "").trim();
      recipientVerified = authUser.emailVerified === true;
    } catch (error) {
      logger.warn("Notification email recipient could not be resolved", { businessId, code: (error as { code?: string })?.code ?? "unknown" });
    }
  }
  const deviceSnapshot = pushEnabled
    ? await businessRef.collection("notificationDevices").limit(MAX_PUSH_DEVICES_PER_OWNER).get()
    : null;
  const devices = deviceSnapshot?.docs ?? [];

  const old = existingDelivery.data() ?? {};
  const oldEmail = (old.email ?? {}) as Record<string, unknown>;
  const oldPush = (old.push ?? {}) as Record<string, unknown>;
  const emailStatus = oldEmail.status === "sent" ? "sent"
    : !emailEnabled ? "disabled"
      : !recipient || !recipientVerified ? "not-configured"
        : !fromAddress || !apiKey ? "not-configured" : "pending";
  const pushStatus = oldPush.status === "sent" ? "sent"
    : !pushEnabled ? "disabled"
      : devices.length === 0 ? "no-device" : "pending";
  const providerConfirmedEmailState = Boolean(oldEmail.providerEventAt) && ["sent", "delivered", "delayed", "failed", "bounced", "complained", "suppressed"].includes(String(oldEmail.status));
  const email = (providerConfirmedEmailState || ["sent", "delivered", "bounced", "complained", "suppressed"].includes(String(oldEmail.status))) ? oldEmail : deliveryChannelState(emailStatus, {
    ...(emailStatus === "not-configured" ? { lastError: !recipient || !recipientVerified ? "verified_account_email_required" : "resend_sender_or_api_key_not_configured" } : {}),
    ...(force ? { attempts: 0, lastAttemptAt: null, lastError: null } : {}),
  });
  const push = oldPush.status === "sent" ? oldPush : deliveryChannelState(pushStatus, {
    ...(pushStatus === "no-device" ? { lastError: "no_registered_push_device" } : {}),
    ...(force ? { attempts: 0, lastAttemptAt: null, lastError: null } : {}),
  });
  const now = Timestamp.now();
  const sentDeviceIds = Array.isArray(old.pushSentDeviceIds) ? old.pushSentDeviceIds.filter((item: unknown) => typeof item === "string") : [];
  const delivery = {
    notificationId,
    businessId,
    email,
    push,
    pushSentDeviceIds: sentDeviceIds,
    status: [email, push].some((channel) => ["pending", "retrying", "sending"].includes(String((channel as Record<string, unknown>).status))) ? "pending" : "completed",
    ...(existingDelivery.exists && old.lastManualRetryAt ? { lastManualRetryAt: old.lastManualRetryAt } : {}),
    createdAt: old.createdAt ?? now,
    updatedAt: now,
  };
  const dueTimes = [email, push]
    .filter((channel) => ["pending", "retrying"].includes(String((channel as Record<string, unknown>).status)))
    .map((channel) => Timestamp.now());
  const nextAttemptAt = dueTimes.length ? dueTimes[0] : null;
  await deliveryRef.set({ ...delivery, nextAttemptAt }, { merge: true });
  const notificationProjection: Record<string, unknown> = {
    "delivery.email.status": email.status,
    "delivery.email.attempts": email.attempts ?? 0,
    "delivery.email.lastError": email.lastError ?? null,
    "delivery.push.status": push.status,
    "delivery.push.attempts": push.attempts ?? 0,
    "delivery.push.lastError": push.lastError ?? null,
    "delivery.updatedAt": now,
  };
  if (email.sentAt) notificationProjection["delivery.email.sentAt"] = email.sentAt;
  if (email.deliveredAt) notificationProjection["delivery.email.deliveredAt"] = email.deliveredAt;
  if (email.lastProviderEvent) notificationProjection["delivery.email.lastProviderEvent"] = email.lastProviderEvent;
  if (email.providerEventAt) notificationProjection["delivery.email.providerEventAt"] = email.providerEventAt;
  if (push.sentAt) notificationProjection["delivery.push.sentAt"] = push.sentAt;
  await notificationRef.update(notificationProjection);
  return { businessRef, notificationRef, deliveryRef, delivery };
}

async function claimDeliveryChannel(deliveryRef: FirebaseFirestore.DocumentReference, channel: DeliveryChannel) {
  return await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(deliveryRef);
    if (!snapshot.exists) return null;
    const root = snapshot.data()!;
    const state = (root[channel] ?? {}) as Record<string, unknown>;
    const status = String(state.status ?? "");
    const nowMs = Date.now();
    const nextAt = toMillis(state.nextAttemptAt);
    const leaseUntil = toMillis(state.leaseUntil);
    if (!["pending", "retrying", "sending"].includes(status)) return null;
    if (status === "sending" && Number.isFinite(leaseUntil) && leaseUntil > nowMs) return null;
    if (status !== "sending" && Number.isFinite(nextAt) && nextAt > nowMs) return null;
    const attempts = Number(state.attempts ?? 0);
    if (attempts >= MAX_NOTIFICATION_DELIVERY_ATTEMPTS) {
      transaction.update(deliveryRef, {
        [`${channel}.status`]: "failed",
        [`${channel}.lastError`]: "retry_limit_reached",
        [`${channel}.nextAttemptAt`]: null,
        [`${channel}.leaseUntil`]: null,
        updatedAt: Timestamp.now(),
      });
      return null;
    }
    transaction.update(deliveryRef, {
      [`${channel}.status`]: "sending",
      [`${channel}.attempts`]: attempts + 1,
      [`${channel}.lastAttemptAt`]: Timestamp.now(),
      [`${channel}.leaseUntil`]: Timestamp.fromMillis(nowMs + 2 * 60_000),
      [`${channel}.nextAttemptAt`]: null,
      updatedAt: Timestamp.now(),
    });
    return { attempts: attempts + 1 };
  });
}

async function finishDeliveryChannel(
  businessId: string,
  notificationId: string,
  channel: DeliveryChannel,
  outcome: { status: "sent" | "retrying" | "failed" | "not-configured" | "no-device" | "disabled"; providerId?: string; error?: string; retryable?: boolean; attempt: number; sentDeviceIds?: string[] },
) {
  const businessRef = db.doc(`businesses/${businessId}`);
  const deliveryRef = businessRef.collection("notificationDeliveries").doc(notificationId);
  const notificationRef = businessRef.collection("notifications").doc(notificationId);
  const now = Timestamp.now();
  const shouldRetry = outcome.status === "retrying" && outcome.attempt < MAX_NOTIFICATION_DELIVERY_ATTEMPTS;
  const proposedStatus = shouldRetry ? "retrying" : outcome.status === "retrying" ? "failed" : outcome.status;
  const proposedNextAttemptAt = shouldRetry ? Timestamp.fromMillis(Date.now() + notificationRetryDelayMs(outcome.attempt)) : null;

  await db.runTransaction(async (transaction) => {
    const [deliverySnapshot, notificationSnapshot] = await Promise.all([
      transaction.get(deliveryRef), transaction.get(notificationRef),
    ]);
    if (!deliverySnapshot.exists) return;
    const delivery = deliverySnapshot.data()!;
    const currentChannel = (delivery[channel] ?? {}) as Record<string, unknown>;
    const finalStatus = resolveDeliveryChannelStatus(channel, currentChannel, proposedStatus);
    const providerStateIsAuthoritative = channel === "email"
      && Boolean(currentChannel.providerEventAt)
      && finalStatus === String(currentChannel.status ?? "");
    const nextAttemptAt = providerStateIsAuthoritative ? null : proposedNextAttemptAt;
    const nextChannelState: Record<string, unknown> = {
      ...currentChannel,
      status: finalStatus,
      attempts: outcome.attempt,
      lastAttemptAt: now,
      leaseUntil: null,
      nextAttemptAt,
      ...(outcome.providerId ? { providerId: currentChannel.providerId ?? outcome.providerId, sentAt: currentChannel.sentAt ?? now } : {}),
      ...(!providerStateIsAuthoritative && outcome.providerId ? { lastError: null } : {}),
      ...(!providerStateIsAuthoritative && outcome.error ? { lastError: outcome.error.slice(0, 160) } : {}),
    };
    const emailState = channel === "email" ? nextChannelState : (delivery.email ?? {}) as Record<string, unknown>;
    const pushState = channel === "push" ? nextChannelState : (delivery.push ?? {}) as Record<string, unknown>;
    const allChannelStates = [emailState, pushState];
    const anyWorking = allChannelStates.some((state) => ["pending", "retrying", "sending"].includes(String(state.status ?? "")));
    const pendingTimes = allChannelStates
      .filter((state) => ["pending", "retrying"].includes(String(state.status ?? "")))
      .map((state) => toMillis(state.nextAttemptAt))
      .filter(Number.isFinite);

    transaction.update(deliveryRef, {
      [channel]: nextChannelState,
      status: anyWorking ? "pending" : "completed",
      nextAttemptAt: pendingTimes.length ? Timestamp.fromMillis(Math.min(...pendingTimes)) : null,
      updatedAt: now,
      ...(outcome.sentDeviceIds ? { pushSentDeviceIds: FieldValue.arrayUnion(...outcome.sentDeviceIds) } : {}),
    });
    if (notificationSnapshot.exists) {
      const clientChannelState = {
        status: finalStatus,
        attempts: outcome.attempt,
        ...(nextChannelState.sentAt ? { sentAt: nextChannelState.sentAt } : {}),
        ...(nextChannelState.deliveredAt ? { deliveredAt: nextChannelState.deliveredAt } : {}),
        ...(nextChannelState.lastProviderEvent ? { lastProviderEvent: nextChannelState.lastProviderEvent } : {}),
        ...(nextChannelState.providerEventAt ? { providerEventAt: nextChannelState.providerEventAt } : {}),
        lastError: nextChannelState.lastError ?? null,
      };
      transaction.update(notificationRef, {
        [`delivery.${channel}`]: clientChannelState,
        "delivery.updatedAt": now,
      });
    }
  });
}

async function sendEmailNotificationDelivery(businessId: string, notificationId: string, notification: FirebaseFirestore.DocumentData, business: FirebaseFirestore.DocumentData, deliveryRef: FirebaseFirestore.DocumentReference) {
  const userSnapshot = await db.doc(`users/${businessId}`).get();
  const preferences = readNotificationPreferences(userSnapshot.data());
  if (!notificationPreferenceEnabled(preferences, "deliveryEmailEnabled")) {
    const current = (await deliveryRef.get()).data()?.email as Record<string, unknown> | undefined;
    await finishDeliveryChannel(businessId, notificationId, "email", { status: "disabled", attempt: Number(current?.attempts ?? 0) });
    return;
  }
  const from = String(process.env.FINAI_NOTIFICATION_FROM_EMAIL ?? "").trim();
  let apiKey = "";
  try { apiKey = RESEND_API_KEY.value(); } catch { apiKey = ""; }
  let authUser: Awaited<ReturnType<ReturnType<typeof getAdminAuth>["getUser"]>> | null = null;
  try { authUser = await getAdminAuth().getUser(businessId); } catch { authUser = null; }
  if (!apiKey || !from || !authUser?.email || authUser.emailVerified !== true) {
    const current = (await deliveryRef.get()).data()?.email as Record<string, unknown> | undefined;
    await finishDeliveryChannel(businessId, notificationId, "email", {
      status: "not-configured", attempt: Number(current?.attempts ?? 0),
      error: !apiKey || !from ? "resend_provider_not_configured" : "verified_account_email_required",
    });
    return;
  }
  const claim = await claimDeliveryChannel(deliveryRef, "email");
  if (!claim) return;
  const content = buildNotificationEmail({
    title: String(notification.title ?? "Business update"),
    message: String(notification.message ?? "There is a new update in your FinAI workspace."),
    businessName: String(business.name ?? "Your business"),
    actionUrl: deliveryActionUrl(),
  });
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": notificationEmailIdempotencyKey(businessId, notificationId),
      },
      body: JSON.stringify({ from, to: [authUser.email], subject: content.subject, html: content.html, text: content.text }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const error = new Error(String(body.message ?? body.name ?? `Resend HTTP ${response.status}`)) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
    const providerId = typeof body.id === "string" ? body.id.trim() : "";
    if (!providerId) throw new Error("resend_missing_provider_message_id");
    await finishDeliveryChannel(businessId, notificationId, "email", {
      status: "sent", attempt: claim.attempts, providerId,
    });
  } catch (error) {
    const statusCode = Number((error as { status?: unknown })?.status ?? 0);
    const retryable = !statusCode || isRetryableDeliveryHttpStatus(statusCode);
    const message = error instanceof Error ? error.message : "email_delivery_failed";
    await finishDeliveryChannel(businessId, notificationId, "email", {
      status: retryable ? "retrying" : "failed", attempt: claim.attempts, retryable,
      error: `resend_${statusCode || "network"}_${message}`,
    });
  }
}

async function sendPushNotificationDelivery(businessId: string, notificationId: string, notification: FirebaseFirestore.DocumentData, businessRef: FirebaseFirestore.DocumentReference, deliveryRef: FirebaseFirestore.DocumentReference) {
  const userSnapshot = await db.doc(`users/${businessId}`).get();
  const preferences = readNotificationPreferences(userSnapshot.data());
  if (!notificationPreferenceEnabled(preferences, "deliveryPushEnabled")) {
    const current = (await deliveryRef.get()).data()?.push as Record<string, unknown> | undefined;
    await finishDeliveryChannel(businessId, notificationId, "push", { status: "disabled", attempt: Number(current?.attempts ?? 0) });
    return;
  }
  const claim = await claimDeliveryChannel(deliveryRef, "push");
  if (!claim) return;
  const devicesSnapshot = await businessRef.collection("notificationDevices").limit(MAX_PUSH_DEVICES_PER_OWNER).get();
  const jobSnapshot = await deliveryRef.get();
  const sent = new Set<string>(Array.isArray(jobSnapshot.data()?.pushSentDeviceIds) ? jobSnapshot.data()!.pushSentDeviceIds : []);
  const targets = devicesSnapshot.docs.filter((device) => !sent.has(device.id) && typeof device.data().token === "string");
  if (!targets.length) {
    await finishDeliveryChannel(businessId, notificationId, "push", {
      status: sent.size ? "sent" : "no-device", attempt: claim.attempts,
      ...(sent.size ? { providerId: "fcm-delivered" } : { error: "no_registered_push_device" }),
    });
    return;
  }
  const appUrl = deliveryActionUrl();
  const messages = targets.map((device) => ({
    token: String(device.data().token),
    // Keep lock-screen content generic: financial amounts, customer names and
    // invoice details remain inside the authenticated workspace/email.
    notification: {
      title: "FinAI business update",
      body: "You have a new business alert. Sign in to review the details.",
    },
    data: {
      notificationId,
      actionView: String(notification.actionView ?? "dashboard"),
      url: "/dashboard",
    },
    webpush: {
      notification: {
        icon: "/finai-192.png",
        badge: "/finai-192.png",
        tag: `finai-${notificationId}`,
        renotify: false,
      },
      ...(appUrl ? { fcmOptions: { link: appUrl } } : {}),
    },
  }));
  try {
    const response = await getMessaging().sendEach(messages);
    const successfulIds: string[] = [];
    const invalidTokenIds: string[] = [];
    let transientFailures = 0;
    let permanentFailures = 0;
    response.responses.forEach((result, index) => {
      const device = targets[index];
      if (result.success) {
        successfulIds.push(device.id);
        return;
      }
      const code = String(result.error?.code ?? "unknown");
      if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
        invalidTokenIds.push(device.id);
      } else if (code === "messaging/server-unavailable" || code === "messaging/internal-error" || code === "messaging/unknown-error" || code === "messaging/message-rate-exceeded" || code === "messaging/quota-exceeded") {
        transientFailures += 1;
      } else {
        permanentFailures += 1;
      }
    });
    if (invalidTokenIds.length) {
      const batch = db.batch();
      invalidTokenIds.forEach((id) => batch.delete(businessRef.collection("notificationDevices").doc(id)));
      await batch.commit();
    }
    const hasSuccess = successfulIds.length > 0 || sent.size > 0;
    const resultStatus = transientFailures > 0 ? "retrying" : hasSuccess ? "sent" : "failed";
    await finishDeliveryChannel(businessId, notificationId, "push", {
      status: resultStatus, attempt: claim.attempts,
      ...(successfulIds.length ? { sentDeviceIds: successfulIds, providerId: `fcm-${successfulIds.length}-accepted` } : hasSuccess ? { providerId: "fcm-previously-accepted" } : { error: `push_no_deliveries_${permanentFailures + invalidTokenIds.length}_permanent_failures` }),
      ...(transientFailures ? { retryable: true, error: `push_${transientFailures}_transient_failures` } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "fcm_delivery_failed";
    await finishDeliveryChannel(businessId, notificationId, "push", {
      status: "retrying", attempt: claim.attempts, retryable: true, error: `fcm_${message}`,
    });
  }
}

async function processNotificationDelivery(businessId: string, notificationId: string) {
  const businessRef = db.doc(`businesses/${businessId}`);
  const notificationRef = businessRef.collection("notifications").doc(notificationId);
  const deliveryRef = businessRef.collection("notificationDeliveries").doc(notificationId);
  const [businessSnapshot, notificationSnapshot, deliverySnapshot] = await Promise.all([
    businessRef.get(), notificationRef.get(), deliveryRef.get(),
  ]);
  if (!businessSnapshot.exists || !notificationSnapshot.exists || !deliverySnapshot.exists) return;
  const business = businessSnapshot.data()!;
  if (business.id !== businessId || business.ownerId !== businessId) return;
  const delivery = deliverySnapshot.data()!;
  const notification = notificationSnapshot.data()!;
  const channels = ["email", "push"] as const;
  for (const channel of channels) {
    const state = (delivery[channel] ?? {}) as Record<string, unknown>;
    if (!['pending', 'retrying', 'sending'].includes(String(state.status))) continue;
    if (channel === "email") await sendEmailNotificationDelivery(businessId, notificationId, notification, business, deliveryRef);
    else await sendPushNotificationDelivery(businessId, notificationId, notification, businessRef, deliveryRef);
  }
  const current = await deliveryRef.get();
  if (!current.exists) return;
  const state = current.data()!;
  const email = (state.email ?? {}) as Record<string, unknown>;
  const push = (state.push ?? {}) as Record<string, unknown>;
  const pending = [email, push].some((item) => ["pending", "retrying", "sending"].includes(String(item.status)));
  const dueTimes = [email, push].filter((item) => ["pending", "retrying"].includes(String(item.status)))
    .map((item) => toMillis(item.nextAttemptAt)).filter(Number.isFinite);
  await deliveryRef.update({ status: pending ? "pending" : "completed", nextAttemptAt: dueTimes.length ? Timestamp.fromMillis(Math.min(...dueTimes)) : null, updatedAt: Timestamp.now() });
  const notificationProjection: Record<string, unknown> = {
    "delivery.email.status": String(email.status ?? "disabled"),
    "delivery.email.attempts": Number(email.attempts ?? 0),
    "delivery.email.lastError": email.lastError ?? null,
    "delivery.push.status": String(push.status ?? "disabled"),
    "delivery.push.attempts": Number(push.attempts ?? 0),
    "delivery.push.lastError": push.lastError ?? null,
    "delivery.updatedAt": Timestamp.now(),
  };
  if (email.sentAt) notificationProjection["delivery.email.sentAt"] = email.sentAt;
  if (email.deliveredAt) notificationProjection["delivery.email.deliveredAt"] = email.deliveredAt;
  if (email.lastProviderEvent) notificationProjection["delivery.email.lastProviderEvent"] = email.lastProviderEvent;
  if (email.providerEventAt) notificationProjection["delivery.email.providerEventAt"] = email.providerEventAt;
  if (push.sentAt) notificationProjection["delivery.push.sentAt"] = push.sentAt;
  await notificationRef.update(notificationProjection);
}

export const queueNotificationDelivery = onDocumentCreated(
  { document: "businesses/{businessId}/notifications/{notificationId}", region: REGION, timeoutSeconds: 120, memory: "256MiB", secrets: [RESEND_API_KEY], retry: true },
  async (event) => {
    const snapshot = event.data;
    if (!snapshot) return;
    const { businessId, notificationId } = event.params;
    try {
      await initializeNotificationDelivery(businessId, notificationId);
      await snapshot.ref.set({ deliveryQueued: true, deliveryQueuedAt: Timestamp.now() }, { merge: true });
      await processNotificationDelivery(businessId, notificationId);
    } catch (error) {
      logger.error("Notification delivery queueing failed", { businessId, notificationId, error: error instanceof Error ? error.message : "unknown" });
      throw error;
    }
  },
);

export const registerNotificationDevice = onCall({ region: REGION, timeoutSeconds: 30 }, async (request) => {
  const uid = requireUid(request);
  const data = (request.data ?? {}) as Record<string, unknown>;
  const token = typeof data.token === "string" ? data.token.trim() : "";
  const deviceId = typeof data.deviceId === "string" ? data.deviceId.trim() : "";
  const platform = data.platform === "web" ? "web" : "";
  if (token.length < 80 || token.length > 4096) throw new HttpsError("invalid-argument", "The push registration token is invalid.");
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(deviceId)) throw new HttpsError("invalid-argument", "The device identifier is invalid.");
  if (!platform) throw new HttpsError("invalid-argument", "Unsupported notification device platform.");
  const businessRef = db.doc(`businesses/${uid}`);
  const business = await businessRef.get();
  if (!business.exists || business.data()?.id !== uid || business.data()?.ownerId !== uid) throw new HttpsError("permission-denied", "This account does not own the business workspace.");
  const devicesRef = businessRef.collection("notificationDevices");
  const tokenId = createHash("sha256").update(token).digest("hex");
  const deviceRef = devicesRef.doc(tokenId);
  const [existingDevice, deviceCount, previousDeviceTokens] = await Promise.all([
    deviceRef.get(), devicesRef.count().get(), devicesRef.where("deviceId", "==", deviceId).get(),
  ]);
  if (!existingDevice.exists && deviceCount.data().count >= MAX_PUSH_DEVICES_PER_OWNER) {
    throw new HttpsError("resource-exhausted", "This workspace already has the maximum number of registered push devices. Remove an old device first.");
  }
  await deviceRef.set({
    businessId: uid,
    token,
    deviceId,
    platform,
    userAgent: String(data.userAgent ?? "").slice(0, 300),
    createdAt: existingDevice.data()?.createdAt ?? Timestamp.now(),
    updatedAt: Timestamp.now(),
    lastSeenAt: Timestamp.now(),
  }, { merge: true });
  const stale = previousDeviceTokens.docs.filter((document) => document.id !== tokenId);
  if (stale.length) {
    const batch = db.batch();
    stale.forEach((document) => batch.delete(document.ref));
    await batch.commit();
  }
  return { registered: true, deviceCount: deviceCount.data().count + (existingDevice.exists ? 0 : 1) - stale.length };
});

export const unregisterNotificationDevice = onCall({ region: REGION }, async (request) => {
  const uid = requireUid(request);
  const data = (request.data ?? {}) as Record<string, unknown>;
  const token = typeof data.token === "string" ? data.token.trim() : "";
  if (token.length < 80 || token.length > 4096) throw new HttpsError("invalid-argument", "The push registration token is invalid.");
  const tokenId = createHash("sha256").update(token).digest("hex");
  const businessRef = db.doc(`businesses/${uid}`);
  const business = await businessRef.get();
  if (!business.exists || business.data()?.id !== uid || business.data()?.ownerId !== uid) throw new HttpsError("permission-denied", "This account does not own the business workspace.");
  await businessRef.collection("notificationDevices").doc(tokenId).delete();
  return { unregistered: true };
});

export const retryNotificationDelivery = onCall(
  { region: REGION, timeoutSeconds: 90, memory: "256MiB", secrets: [RESEND_API_KEY] },
  async (request) => {
    const uid = requireUid(request);
    const data = (request.data ?? {}) as Record<string, unknown>;
    const notificationId = assertId(data.notificationId, "Notification ID");
    try {
      const businessRef = db.doc(`businesses/${uid}`);
      const notificationRef = businessRef.collection("notifications").doc(notificationId);
      const deliveryRef = businessRef.collection("notificationDeliveries").doc(notificationId);
      await db.runTransaction(async (transaction) => {
        const userRef = db.doc(`users/${uid}`);
        const [businessSnapshot, userSnapshot, notificationSnapshot, deliverySnapshot] = await Promise.all([
          transaction.get(businessRef), transaction.get(userRef), transaction.get(notificationRef), transaction.get(deliveryRef),
        ]);
        const business = businessSnapshot.data();
        if (!businessSnapshot.exists || business?.id !== uid || business?.ownerId !== uid) {
          throw new HttpsError("permission-denied", "This account does not own the business workspace.");
        }
        if (!notificationSnapshot.exists) throw new HttpsError("not-found", "The notification no longer exists.");
        const delivery = deliverySnapshot.data() ?? {};
        const lastRetry = toMillis(delivery.lastManualRetryAt);
        if (Number.isFinite(lastRetry) && Date.now() - lastRetry < 60_000) {
          throw new HttpsError("resource-exhausted", "This notification was retried recently. Wait one minute before trying again.");
        }
        const activeLease = ([delivery.email, delivery.push] as Array<Record<string, unknown> | undefined>)
          .filter(Boolean)
          .some((channel) => channel?.status === "sending" && toMillis(channel.leaseUntil) > Date.now());
        if (activeLease) throw new HttpsError("failed-precondition", "A delivery attempt is already in progress.");
        const preferences = readNotificationPreferences(userSnapshot.data());
        const retryable = canRetryNotificationDeliveryChannel(delivery.email as Record<string, unknown> | undefined, notificationPreferenceEnabled(preferences, "deliveryEmailEnabled"))
          || canRetryNotificationDeliveryChannel(delivery.push as Record<string, unknown> | undefined, notificationPreferenceEnabled(preferences, "deliveryPushEnabled"));
        if (deliverySnapshot.exists && !retryable) {
          throw new HttpsError("failed-precondition", "There is no failed or retryable delivery channel for this notification.");
        }
        transaction.set(deliveryRef, { notificationId, businessId: uid, lastManualRetryAt: Timestamp.now(), updatedAt: Timestamp.now() }, { merge: true });
      });
      const initialized = await initializeNotificationDelivery(uid, notificationId, true);
      await processNotificationDelivery(uid, notificationId);
      const current = await initialized.deliveryRef.get();
      const state = current.data() ?? {};
      return {
        emailStatus: String((state.email as Record<string, unknown> | undefined)?.status ?? "unknown"),
        pushStatus: String((state.push as Record<string, unknown> | undefined)?.status ?? "unknown"),
      };
    } catch (error) { return callableError(error); }
  },
);

export const resendDeliveryWebhook = onRequest(
  { region: REGION, timeoutSeconds: 60, memory: "256MiB", secrets: [RESEND_WEBHOOK_SECRET] },
  async (request, response) => {
    if (request.method !== "POST") {
      response.set("Allow", "POST").status(405).send("Method not allowed");
      return;
    }
    const rawBody = (request as typeof request & { rawBody?: Buffer }).rawBody;
    const secret = RESEND_WEBHOOK_SECRET.value();
    const headers = {
      id: String(request.header("svix-id") ?? ""),
      timestamp: String(request.header("svix-timestamp") ?? ""),
      signature: String(request.header("svix-signature") ?? ""),
    };
    if (!rawBody || rawBody.length > 1024 * 1024 || !verifyResendWebhookSignature({ ...headers, rawBody: rawBody.toString("utf8"), secret })) {
      response.status(401).send("Invalid webhook signature");
      return;
    }
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
    } catch {
      response.status(400).send("Invalid JSON payload");
      return;
    }
    const mappedStatus = mapResendDeliveryEvent(String(event.type ?? ""));
    const payload = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : {};
    const providerId = String(payload.email_id ?? "").trim();
    if (!mappedStatus || !providerId) {
      response.status(200).json({ received: true, ignored: true });
      return;
    }
    const matches = await db.collectionGroup("notificationDeliveries")
      .where("email.providerId", "==", providerId)
      .limit(20)
      .get();
    if (matches.empty) {
      response.status(503).json({ received: false, retry: true, reason: "delivery_mapping_not_ready" });
      return;
    }
    let updated = 0;
    const eventCreatedAt = typeof event.created_at === "string" ? new Date(event.created_at) : new Date();
    const providerEventAt = Number.isFinite(eventCreatedAt.getTime()) ? Timestamp.fromDate(eventCreatedAt) : Timestamp.now();
    for (const match of matches.docs) {
      const segments = match.ref.path.split("/");
      if (segments.length !== 4 || segments[0] !== "businesses" || segments[2] !== "notificationDeliveries") continue;
      const businessId = segments[1];
      const notificationId = match.id;
      const deliveryRef = match.ref;
      const notificationRef = db.doc(`businesses/${businessId}/notifications/${notificationId}`);
      const eventRef = deliveryRef.collection("webhookEvents").doc(headers.id);
      const changed = await db.runTransaction(async (transaction) => {
        const [eventSnapshot, deliverySnapshot, notificationSnapshot] = await Promise.all([
          transaction.get(eventRef), transaction.get(deliveryRef), transaction.get(notificationRef),
        ]);
        if (eventSnapshot.exists || !deliverySnapshot.exists || !notificationSnapshot.exists) return false;
        const currentEmail = (deliverySnapshot.data()?.email ?? {}) as Record<string, unknown>;
        if (String(currentEmail.providerId ?? "") !== providerId) return false;
        const previousEventMillis = toMillis(currentEmail.providerEventAt);
        if (Number.isFinite(previousEventMillis) && providerEventAt.toMillis() < previousEventMillis) {
          transaction.create(eventRef, { eventType: String(event.type), providerId, ignoredAsOutOfOrder: true, receivedAt: Timestamp.now() });
          return false;
        }
        const pushState = (deliverySnapshot.data()?.push ?? {}) as Record<string, unknown>;
        const pushPending = ["pending", "retrying", "sending"].includes(String(pushState.status ?? ""));
        transaction.update(deliveryRef, {
          "email.status": mappedStatus,
          "email.lastProviderEvent": String(event.type),
          "email.providerEventAt": providerEventAt,
          "email.providerEventId": headers.id,
          ...(mappedStatus === "delivered" ? { "email.deliveredAt": providerEventAt } : {}),
          ...(["bounced", "complained", "suppressed", "failed"].includes(mappedStatus) ? { "email.failedAt": providerEventAt } : {}),
          status: pushPending ? "pending" : "completed",
          ...(pushPending && pushState.nextAttemptAt ? { nextAttemptAt: pushState.nextAttemptAt } : { nextAttemptAt: null }),
          updatedAt: Timestamp.now(),
        });
        transaction.update(notificationRef, {
          "delivery.email.status": mappedStatus,
          "delivery.email.lastProviderEvent": String(event.type),
          "delivery.email.providerEventAt": providerEventAt,
          ...(mappedStatus === "delivered" ? { "delivery.email.deliveredAt": providerEventAt } : {}),
          "delivery.updatedAt": Timestamp.now(),
        });
        transaction.create(eventRef, { eventType: String(event.type), providerId, receivedAt: Timestamp.now() });
        return true;
      });
      if (changed) updated += 1;
    }
    response.status(200).json({ received: true, updated });
  },
);



/* Scheduled execution moved to src/app/api/cron/notification-delivery and cron-job.org. */

/**
 * Scheduled trusted-backend job. Writes aggregate counts only; never exports
 * tenant IDs, customer names/emails, contact details, products, invoices,
 * payment references, or transaction contents into platform metrics.
 */
/* Scheduled execution moved to src/app/api/cron/platform-metrics and cron-job.org. */
