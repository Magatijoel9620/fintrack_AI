/**
 * finAI scheduled jobs hosted on Vercel and invoked by cron-job.org.
 *
 * This module intentionally reuses the existing Firestore schema and pure
 * business/notification policy modules. It does not migrate or replace the
 * Firebase database, Authentication, security rules, or callable transaction
 * handlers.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  FieldPath,
  FieldValue,
  Timestamp,
  getFirestore,
  type DocumentData,
  type DocumentReference,
  type Firestore,
  type QuerySnapshot,
} from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { getMessaging } from "firebase-admin/messaging";
import { getFirebaseAdminApp } from "@/lib/firebase-admin";
import { safeCronErrorDetails } from "./cron-diagnostics.mjs";
import { shouldSkipPlatformMetricsRefresh } from "./cron-schedule-policy.mjs";
import {
  DAY_MS,
  toMillis,
  calculateInvoiceBalancesForAlerts,
  shouldNotifyForAlertState,
  invoiceDueTimestamp,
  evaluateBudgetThresholds,
  evaluateSubscriptionExpiry,
  compareSalesPeriods,
} from "../../../functions/src/notification-core.js";
import {
  evaluateUnusualExpenses,
  evaluateCashflowWarning,
  evaluateGrossMarginTrend,
} from "../../../functions/src/financial-intelligence-core.js";
import {
  MAX_NOTIFICATION_DELIVERY_ATTEMPTS,
  notificationRetryDelayMs,
  isRetryableDeliveryHttpStatus,
  buildNotificationEmail,
  notificationEmailIdempotencyKey,
  resolveDeliveryChannelStatus,
  canRetryNotificationDeliveryChannel,
} from "../../../functions/src/notification-delivery-core.js";

const SUPPORTED_CURRENCIES = new Set(["KES", "USD", "EUR", "GBP", "JPY"]);
const MAX_PUSH_DEVICES_PER_OWNER = 20;
const CRON_LOCK_LEASE_MS = 45_000;
const BUSINESS_ALERTS_BATCH_SIZE = 3;
const DELIVERY_BATCH_SIZE = 4;

let db: Firestore;
let adminAuth: ReturnType<typeof getAuth>;
let adminMessaging: ReturnType<typeof getMessaging>;

function ensureAdmin(): void {
  if (db && adminAuth && adminMessaging) return;
  const app = getFirebaseAdminApp("finai-vercel-cron-admin");
  db = getFirestore(app);
  adminAuth = getAuth(app);
  adminMessaging = getMessaging(app);
}

function nairobiCalendarDate(value: Date | string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(value));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function nairobiHour(value: Date): number {
  return Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi", hour: "2-digit", hourCycle: "h23",
  }).format(value));
}

async function withCronLock<T>(jobName: string, work: () => Promise<T>): Promise<{ locked: true } | { locked: false; result: T }> {
  ensureAdmin();
  const lockRef = db.collection("finaiCronLocks").doc(jobName);
  const token = randomUUID();
  const nowMs = Date.now();
  const acquired = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(lockRef);
    const leaseUntil = toMillis(snapshot.data()?.leaseUntil);
    if (snapshot.exists && Number.isFinite(leaseUntil) && leaseUntil > nowMs) return false;
    transaction.set(lockRef, {
      token,
      leaseUntil: Timestamp.fromMillis(nowMs + CRON_LOCK_LEASE_MS),
      updatedAt: Timestamp.now(),
    });
    return true;
  });
  if (!acquired) return { locked: true };
  try {
    return { locked: false, result: await work() };
  } finally {
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(lockRef);
      if (snapshot.exists && snapshot.data()?.token === token) transaction.delete(lockRef);
    }).catch((error) => console.error("Cron lock release failed", { jobName, ...safeCronErrorDetails(error) }));
  }
}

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

function readNotificationPreferences(userData: DocumentData | undefined): Record<string, unknown> {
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
  businessRef: DocumentReference,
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
      deliveryQueued: false,
      createdAt: Timestamp.now(),
      isRead: false,
    });
    created = true;
  });
  return created;
}

function snapshotRecords(snapshot: QuerySnapshot): Array<Record<string, unknown>> {
  return snapshot.docs.map((document) => ({ ...document.data(), id: document.id }));
}

export async function processBusinessAlerts(businessId: string, now = new Date()): Promise<number> {
  const businessRef = db.doc(`businesses/${businessId}`);
  const [businessSnapshot, userSnapshot] = await Promise.all([
    businessRef.get(), db.doc(`users/${businessId}`).get(),
  ]);
  if (!businessSnapshot.exists) return 0;
  const business = businessSnapshot.data()!;
  if (business.id !== businessId || business.ownerId !== businessId) {
    console.warn("Notification scan skipped for an unverified business owner");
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

export async function initializeNotificationDelivery(businessId: string, notificationId: string, force = false) {
  const businessRef = db.doc(`businesses/${businessId}`);
  const notificationRef = businessRef.collection("notifications").doc(notificationId);
  const deliveryRef = businessRef.collection("notificationDeliveries").doc(notificationId);
  const [businessSnapshot, notificationSnapshot, userSnapshot, existingDelivery] = await Promise.all([
    businessRef.get(), notificationRef.get(), db.doc(`users/${businessId}`).get(), deliveryRef.get(),
  ]);
  if (!businessSnapshot.exists || businessSnapshot.data()?.id !== businessId || businessSnapshot.data()?.ownerId !== businessId) {
    throw new Error("The business workspace owner could not be verified.");
  }
  if (!notificationSnapshot.exists) throw new Error("The notification no longer exists.");
  if (existingDelivery.exists && !force) return { businessRef, notificationRef, deliveryRef, delivery: existingDelivery.data()! };

  const preferences = readNotificationPreferences(userSnapshot.data());
  const emailEnabled = preferences.deliveryEmailEnabled === true;
  const pushEnabled = preferences.deliveryPushEnabled === true;
  const fromAddress = String(process.env.FINAI_NOTIFICATION_FROM_EMAIL ?? "").trim();
  let apiKey = "";
  try { apiKey = String(process.env.RESEND_API_KEY ?? ""); } catch { apiKey = ""; }

  let recipient = "";
  let recipientVerified = false;
  if (emailEnabled) {
    try {
      const authUser = await adminAuth.getUser(businessId);
      recipient = String(authUser.email ?? "").trim();
      recipientVerified = authUser.emailVerified === true;
    } catch (error) {
      console.warn("Notification email recipient could not be resolved", safeCronErrorDetails(error));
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

async function claimDeliveryChannel(deliveryRef: DocumentReference, channel: DeliveryChannel) {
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

async function sendEmailNotificationDelivery(businessId: string, notificationId: string, notification: DocumentData, business: DocumentData, deliveryRef: DocumentReference) {
  const userSnapshot = await db.doc(`users/${businessId}`).get();
  const preferences = readNotificationPreferences(userSnapshot.data());
  if (!notificationPreferenceEnabled(preferences, "deliveryEmailEnabled")) {
    const current = (await deliveryRef.get()).data()?.email as Record<string, unknown> | undefined;
    await finishDeliveryChannel(businessId, notificationId, "email", { status: "disabled", attempt: Number(current?.attempts ?? 0) });
    return;
  }
  const from = String(process.env.FINAI_NOTIFICATION_FROM_EMAIL ?? "").trim();
  let apiKey = "";
  try { apiKey = String(process.env.RESEND_API_KEY ?? ""); } catch { apiKey = ""; }
  let authUser: Awaited<ReturnType<ReturnType<typeof getAuth>["getUser"]>> | null = null;
  try { authUser = await adminAuth.getUser(businessId); } catch { authUser = null; }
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
      signal: AbortSignal.timeout(8_000),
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

async function sendPushNotificationDelivery(businessId: string, notificationId: string, notification: DocumentData, businessRef: DocumentReference, deliveryRef: DocumentReference) {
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
    const response = await adminMessaging.sendEach(messages);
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

export async function processNotificationDelivery(businessId: string, notificationId: string) {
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



/**
 * Daily Nairobi business-alert sweep. cron-job.org calls this route every minute;
 * this worker resumes a Firestore cursor and processes a small batch each time,
 * staying safely below cron-job.org's 30-second HTTP timeout.
 */
/**
 * Authenticated owner-triggered refresh. This replaces the old
 * refreshBusinessAlerts Firebase callable so Spark/Vercel deployments can
 * request an immediate scan without deploying Cloud Functions.
 */
export async function runManualBusinessAlertRefresh(businessId: string) {
  ensureAdmin();
  const businessRef = db.doc(`businesses/${businessId}`);
  const businessSnapshot = await businessRef.get();
  const business = businessSnapshot.data();
  if (!businessSnapshot.exists || business?.id !== businessId || business?.ownerId !== businessId) {
    const error = new Error("This account does not own the business workspace.") as Error & { code?: string };
    error.code = "permission-denied";
    throw error;
  }

  // Match the existing callable's 30-second manual refresh cooldown. The
  // scheduled daily sweep is independent and continues to use its own cursor.
  const refreshGuardRef = businessRef.collection("alertStates").doc("manual-refresh");
  const nowMs = Date.now();
  const reservationId = `${nowMs}-${Math.random().toString(36).slice(2)}`;
  await db.runTransaction(async (transaction) => {
    const current = await transaction.get(refreshGuardRef);
    const data = current.data() ?? {};
    const lastRun = toMillis(data.lastRunAt);
    const inProgressAt = toMillis(data.inProgressAt);
    const retryAfterSeconds = Number.isFinite(lastRun) ? Math.max(1, Math.ceil((30_000 - (nowMs - lastRun)) / 1000)) : 1;
    if ((Number.isFinite(lastRun) && nowMs - lastRun < 30_000) || (Number.isFinite(inProgressAt) && nowMs - inProgressAt < 120_000)) {
      const error = new Error("Business alerts were refreshed recently.") as Error & { code?: string; retryAfterSeconds?: number; previousRefreshSucceeded?: boolean };
      error.code = "resource-exhausted";
      error.retryAfterSeconds = Number.isFinite(lastRun) && nowMs - lastRun < 30_000 ? retryAfterSeconds : Math.max(1, Math.ceil((120_000 - (nowMs - inProgressAt)) / 1000));
      error.previousRefreshSucceeded = Number.isFinite(lastRun) && nowMs - lastRun < 30_000;
      throw error;
    }
    transaction.set(refreshGuardRef, { inProgressAt: Timestamp.fromMillis(nowMs), reservationId, updatedAt: Timestamp.now() }, { merge: true });
  });

  try {
    const createdCount = await processBusinessAlerts(businessId);
    await db.runTransaction(async (transaction) => {
      const current = await transaction.get(refreshGuardRef);
      if (current.data()?.reservationId === reservationId) transaction.set(refreshGuardRef, { lastRunAt: Timestamp.now(), inProgressAt: null, reservationId: null, updatedAt: Timestamp.now() }, { merge: true });
    });
    return { createdCount, checkedAt: Timestamp.now().toDate().toISOString() };
  } catch (error) {
    await db.runTransaction(async (transaction) => {
      const current = await transaction.get(refreshGuardRef);
      if (current.data()?.reservationId === reservationId) transaction.set(refreshGuardRef, { inProgressAt: null, reservationId: null, updatedAt: Timestamp.now() }, { merge: true });
    }).catch(() => undefined);
    throw error;
  }
}

/**
 * Owner-triggered retry for a notification's email/push delivery channels.
 * Replaces the old retryNotificationDelivery callable so this action remains
 * available on Firebase Spark with the Vercel-hosted trusted backend.
 */
export async function runNotificationDeliveryRetry(businessId: string, notificationId: string) {
  ensureAdmin();
  const businessRef = db.doc(`businesses/${businessId}`);
  const notificationRef = businessRef.collection("notifications").doc(notificationId);
  const deliveryRef = businessRef.collection("notificationDeliveries").doc(notificationId);

  await db.runTransaction(async (transaction) => {
    const userRef = db.doc(`users/${businessId}`);
    const [businessSnapshot, userSnapshot, notificationSnapshot, deliverySnapshot] = await Promise.all([
      transaction.get(businessRef),
      transaction.get(userRef),
      transaction.get(notificationRef),
      transaction.get(deliveryRef),
    ]);
    const business = businessSnapshot.data();
    if (!businessSnapshot.exists || business?.id !== businessId || business?.ownerId !== businessId) {
      const error = new Error("This account does not own the business workspace.") as Error & { code?: string };
      error.code = "permission-denied";
      throw error;
    }
    if (!notificationSnapshot.exists) {
      const error = new Error("The notification no longer exists.") as Error & { code?: string };
      error.code = "not-found";
      throw error;
    }

    const delivery = deliverySnapshot.data() ?? {};
    const lastRetry = toMillis(delivery.lastManualRetryAt);
    if (Number.isFinite(lastRetry) && Date.now() - lastRetry < 60_000) {
      const error = new Error("This notification was retried recently. Wait one minute before trying again.") as Error & { code?: string };
      error.code = "resource-exhausted";
      throw error;
    }
    const activeLease = ([delivery.email, delivery.push] as Array<Record<string, unknown> | undefined>)
      .filter(Boolean)
      .some((channel) => channel?.status === "sending" && toMillis(channel.leaseUntil) > Date.now());
    if (activeLease) {
      const error = new Error("A delivery attempt is already in progress.") as Error & { code?: string };
      error.code = "failed-precondition";
      throw error;
    }

    const preferences = readNotificationPreferences(userSnapshot.data());
    const retryable = canRetryNotificationDeliveryChannel(
      delivery.email as Record<string, unknown> | undefined,
      notificationPreferenceEnabled(preferences, "deliveryEmailEnabled"),
    ) || canRetryNotificationDeliveryChannel(
      delivery.push as Record<string, unknown> | undefined,
      notificationPreferenceEnabled(preferences, "deliveryPushEnabled"),
    );
    if (deliverySnapshot.exists && !retryable) {
      const error = new Error("There is no failed or retryable delivery channel for this notification.") as Error & { code?: string };
      error.code = "failed-precondition";
      throw error;
    }

    transaction.set(deliveryRef, {
      notificationId,
      businessId,
      lastManualRetryAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    }, { merge: true });
  });

  const initialized = await initializeNotificationDelivery(businessId, notificationId, true);
  await processNotificationDelivery(businessId, notificationId);
  const current = await initialized.deliveryRef.get();
  const state = current.data() ?? {};
  return {
    emailStatus: String((state.email as Record<string, unknown> | undefined)?.status ?? "unknown"),
    pushStatus: String((state.push as Record<string, unknown> | undefined)?.status ?? "unknown"),
  };
}

export async function runBusinessAlertsCronBatch(now = new Date()) {
  ensureAdmin();
  const wrapped = await withCronLock("business-alerts", async () => {
    const stateRef = db.doc("finaiCronState/business-alerts");
    const stateSnapshot = await stateRef.get();
    const state = stateSnapshot.data() ?? {};
    const today = nairobiCalendarDate(now);

    if (state.status === "completed" && state.runDate === today) {
      return { skipped: true, reason: "already-completed-today", processed: 0, notificationsCreated: 0 };
    }

    let runDate = String(state.runDate ?? "");
    let runAtMs = Number(state.runAtMs);
    let cursor = typeof state.cursor === "string" ? state.cursor : "";
    let processed = Number(state.processed ?? 0);
    let created = Number(state.notificationsCreated ?? 0);
    let failed = Number(state.failed ?? 0);

    const activeRun = state.status === "running" && Number.isFinite(runAtMs) && runDate;
    if (!activeRun) {
      if (nairobiHour(now) < 8) {
        return { skipped: true, reason: "before-08-00-africa-nairobi", processed: 0, notificationsCreated: 0 };
      }
      runDate = today;
      runAtMs = now.getTime();
      cursor = "";
      processed = 0;
      created = 0;
      failed = 0;
      await stateRef.set({
        job: "business-alerts", status: "running", runDate, runAtMs,
        cursor: "", processed, notificationsCreated: created, failed,
        startedAt: Timestamp.now(), updatedAt: Timestamp.now(),
      }, { merge: true });
    }

    const businessQuery = db.collection("businesses")
      .orderBy(FieldPath.documentId())
      .limit(BUSINESS_ALERTS_BATCH_SIZE);
    const page = cursor ? await businessQuery.startAfter(cursor).get() : await businessQuery.get();
    let pageCreated = 0;
    let pageProcessed = 0;
    let pageFailed = 0;
    let nextCursor = cursor;

    for (const businessDocument of page.docs) {
      try {
        pageCreated += await processBusinessAlerts(businessDocument.id, new Date(runAtMs));
        pageProcessed += 1;
      } catch (error) {
        pageFailed += 1;
        console.error("Business alert cron item failed", safeCronErrorDetails(error));
      }
      nextCursor = businessDocument.id;
    }

    processed += pageProcessed;
    created += pageCreated;
    failed += pageFailed;
    const completed = page.size < BUSINESS_ALERTS_BATCH_SIZE;
    await stateRef.set({
      job: "business-alerts", status: completed ? "completed" : "running",
      runDate, runAtMs, cursor: completed ? "" : nextCursor,
      processed, notificationsCreated: created, failed,
      ...(completed ? { completedAt: Timestamp.now() } : {}),
      updatedAt: Timestamp.now(),
    }, { merge: true });

    return {
      skipped: false,
      runDate,
      batchBusinesses: page.size,
      processed,
      notificationsCreated: created,
      failed,
      completed,
      nextCursor: completed ? null : nextCursor,
    };
  });
  return wrapped.locked ? { skipped: true, reason: "already-running" } : wrapped.result;
}

function notificationPathParts(path: string): { businessId: string; notificationId: string } | null {
  const segments = path.split("/");
  if (segments.length !== 4 || segments[0] !== "businesses" || segments[2] !== "notifications") return null;
  return { businessId: segments[1], notificationId: segments[3] };
}

function deliveryPathParts(path: string): { businessId: string; notificationId: string } | null {
  const segments = path.split("/");
  if (segments.length !== 4 || segments[0] !== "businesses" || segments[2] !== "notificationDeliveries") return null;
  return { businessId: segments[1], notificationId: segments[3] };
}

/**
 * Polls the durable notification outbox and retries due deliveries. The queue
 * marker is written by current server-side notification creators; a small
 * recent-document backfill also catches notifications created before the
 * marker was introduced.
 */
export async function runNotificationDeliveryCronBatch() {
  ensureAdmin();
  const wrapped = await withCronLock("notification-delivery", async () => {
    const now = Timestamp.now();
    const [queuedSnapshot, dueSnapshot, recentSnapshot] = await Promise.all([
      db.collectionGroup("notifications").where("deliveryQueued", "==", false).limit(DELIVERY_BATCH_SIZE).get(),
      db.collectionGroup("notificationDeliveries").where("nextAttemptAt", "<=", now).limit(DELIVERY_BATCH_SIZE).get(),
      db.collectionGroup("notifications").orderBy("createdAt", "desc").limit(25).get(),
    ]);

    const candidates = new Map<string, { businessId: string; notificationId: string; initialize: boolean }>();
    for (const document of queuedSnapshot.docs) {
      const parts = notificationPathParts(document.ref.path);
      if (parts) candidates.set(document.ref.path, { ...parts, initialize: true });
    }
    for (const document of dueSnapshot.docs) {
      const parts = deliveryPathParts(document.ref.path);
      if (parts) candidates.set(`businesses/${parts.businessId}/notifications/${parts.notificationId}`, { ...parts, initialize: false });
    }
    // Backfill only a small recent window for legacy notification documents
    // that predate deliveryQueued. Existing delivery documents are not resent.
    for (const document of recentSnapshot.docs) {
      if (document.data().deliveryQueued !== undefined) continue;
      const parts = notificationPathParts(document.ref.path);
      if (!parts) continue;
      const deliveryRef = db.doc(`businesses/${parts.businessId}/notificationDeliveries/${parts.notificationId}`);
      const deliverySnapshot = await deliveryRef.get();
      if (deliverySnapshot.exists) {
        await document.ref.set({ deliveryQueued: true, deliveryQueuedAt: Timestamp.now() }, { merge: true });
      } else {
        candidates.set(document.ref.path, { ...parts, initialize: true });
      }
    }

    const selected = [...candidates.values()].slice(0, DELIVERY_BATCH_SIZE);
    let initialized = 0;
    let processed = 0;
    let failed = 0;
    await runWithConcurrency(selected, 2, async (item) => {
      try {
        const notificationRef = db.doc(`businesses/${item.businessId}/notifications/${item.notificationId}`);
        if (item.initialize) {
          await initializeNotificationDelivery(item.businessId, item.notificationId);
          await notificationRef.set({ deliveryQueued: true, deliveryQueuedAt: Timestamp.now() }, { merge: true });
          initialized += 1;
        }
        await processNotificationDelivery(item.businessId, item.notificationId);
        processed += 1;
      } catch (error) {
        failed += 1;
        console.error("Notification delivery cron item failed", safeCronErrorDetails(error));
      }
    });
    return {
      skipped: false,
      queuedNotifications: queuedSnapshot.size,
      dueDeliveries: dueSnapshot.size,
      initialized,
      processed,
      failed,
    };
  });
  return wrapped.locked ? { skipped: true, reason: "already-running" } : wrapped.result;
}

/**
 * Refreshes aggregate-only platform metrics. No tenant-level identifiers or
 * transaction contents are copied into the platform metrics document.
 */
export async function runPlatformMetricsCron() {
  ensureAdmin();
  const wrapped = await withCronLock("platform-metrics", async () => {
    const stateRef = db.doc("finaiCronState/platform-metrics");
    const state = (await stateRef.get()).data() ?? {};
    const lastRunAt = toMillis(state.lastRunAt);
    if (shouldSkipPlatformMetricsRefresh(state.lastStatus, lastRunAt, Date.now())) {
      return { skipped: true, reason: "refreshed-within-55-minutes" };
    }

    try {
      const businesses = db.collection("businesses");
      const users = db.collection("users");
      const [businessCount, userCount, activeCount, trialingCount, suspendedCount,
        customerCount, supplierCount, productCount, salesCount, purchaseCount,
        paymentCount, pendingPaymentRequestCount] = await Promise.all([
        businesses.count().get(), users.count().get(),
        businesses.where("subscription.status", "==", "active").count().get(),
        businesses.where("subscription.status", "==", "trialing").count().get(),
        businesses.where("subscription.status", "==", "suspended").count().get(),
        db.collectionGroup("customers").count().get(),
        db.collectionGroup("suppliers").count().get(),
        db.collectionGroup("products").count().get(),
        db.collectionGroup("sales").count().get(),
        db.collectionGroup("purchases").count().get(),
        db.collectionGroup("payments").count().get(),
        db.collectionGroup("subscriptionPaymentRequests").where("status", "==", "pending_review").count().get(),
      ]);
      await db.doc("platformMetrics/overview").set({
        registeredBusinesses: businessCount.data().count,
        registeredUsers: userCount.data().count,
        activeBusinesses: activeCount.data().count,
        trialingBusinesses: trialingCount.data().count,
        suspendedBusinesses: suspendedCount.data().count,
        totalCustomers: customerCount.data().count,
        totalSuppliers: supplierCount.data().count,
        totalProducts: productCount.data().count,
        totalSales: salesCount.data().count,
        totalPurchases: purchaseCount.data().count,
        totalPayments: paymentCount.data().count,
        pendingPaymentRequests: pendingPaymentRequestCount.data().count,
        serviceStatus: "healthy",
        lastUpdated: FieldValue.serverTimestamp(),
      }, { merge: true });
      await stateRef.set({ lastRunAt: Timestamp.now(), lastStatus: "healthy", updatedAt: Timestamp.now() }, { merge: true });
      return { skipped: false, serviceStatus: "healthy" };
    } catch (error) {
      await db.doc("platformMetrics/overview").set({ serviceStatus: "degraded", lastUpdated: FieldValue.serverTimestamp() }, { merge: true });
      await stateRef.set({ lastRunAt: Timestamp.now(), lastStatus: "degraded", updatedAt: Timestamp.now() }, { merge: true });
      throw error;
    }
  });
  return wrapped.locked ? { skipped: true, reason: "already-running" } : wrapped.result;
}

/** Verify and persist Resend webhook delivery events on Vercel. */
export async function handleResendWebhook(input: {
  rawBody: string;
  id: string;
  timestamp: string;
  signature: string;
}) {
  ensureAdmin();
  const { verifyResendWebhookSignature, mapResendDeliveryEvent } = await import("../../../functions/src/notification-webhook-core.js");
  const secret = String(process.env.RESEND_WEBHOOK_SECRET ?? "");
  if (!secret || !verifyResendWebhookSignature({ ...input, secret })) {
    return { status: 401, body: { error: "invalid_signature" } };
  }
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(input.rawBody) as Record<string, unknown>;
  } catch {
    return { status: 400, body: { error: "invalid_json" } };
  }
  const mappedStatus = mapResendDeliveryEvent(String(event.type ?? ""));
  const payload = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : {};
  const providerId = String(payload.email_id ?? "").trim();
  if (!mappedStatus || !providerId) return { status: 200, body: { received: true, ignored: true } };

  const matches = await db.collectionGroup("notificationDeliveries")
    .where("email.providerId", "==", providerId).limit(20).get();
  if (matches.empty) return { status: 503, body: { received: false, retry: true, reason: "delivery_mapping_not_ready" } };

  let updated = 0;
  const eventDate = typeof event.created_at === "string" ? new Date(event.created_at) : new Date();
  const providerEventAt = Number.isFinite(eventDate.getTime()) ? Timestamp.fromDate(eventDate) : Timestamp.now();
  for (const match of matches.docs) {
    const parts = deliveryPathParts(match.ref.path);
    if (!parts) continue;
    const deliveryRef = match.ref;
    const notificationRef = db.doc(`businesses/${parts.businessId}/notifications/${parts.notificationId}`);
    const eventRef = deliveryRef.collection("webhookEvents").doc(input.id);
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
        "email.providerEventId": input.id,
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
  return { status: 200, body: { received: true, updated } };
}
