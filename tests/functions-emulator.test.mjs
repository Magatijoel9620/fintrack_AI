import test, { before } from "node:test";
import assert from "node:assert/strict";

const projectId = process.env.GCLOUD_PROJECT || "demo-finai";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080";
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || "127.0.0.1:9099";
const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST || "127.0.0.1:5001";
const firestoreBase = `http://${firestoreHost}/v1/projects/${projectId}/databases/(default)/documents`;
const authBase = `http://${authHost}/identitytoolkit.googleapis.com/v1`;
const functionsBase = `http://${functionsHost}/${projectId}/europe-west1`;
let sequence = 0;

function encodeValue(input) {
  if (input === null) return { nullValue: null };
  if (typeof input === "string") return { stringValue: input };
  if (typeof input === "boolean") return { booleanValue: input };
  if (typeof input === "number") return Number.isInteger(input)
    ? { integerValue: String(input) }
    : { doubleValue: input };
  if (input instanceof Date) return { timestampValue: input.toISOString() };
  if (Array.isArray(input)) return { arrayValue: { values: input.map(encodeValue) } };
  if (typeof input === "object") return { mapValue: { fields: fields(input) } };
  throw new TypeError(`Unsupported Firestore test value: ${String(input)}`);
}

function fields(input) {
  return Object.fromEntries(Object.entries(input).map(([key, item]) => [key, encodeValue(item)]));
}

function decodeValue(value) {
  if (!value || typeof value !== "object") return value;
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("nullValue" in value) return null;
  if ("timestampValue" in value) return value.timestampValue;
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(decodeValue);
  if ("mapValue" in value) return decodeFields(value.mapValue.fields ?? {});
  return value;
}

function decodeFields(input) {
  return Object.fromEntries(Object.entries(input ?? {}).map(([key, value]) => [key, decodeValue(value)]));
}

async function request(url, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await response.text();
  let parsed;
  try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = raw; }
  return { status: response.status, ok: response.ok, data: parsed };
}

async function createUser() {
  const email = `finai-functions-${process.pid}-${++sequence}@example.test`;
  const result = await request(`${authBase}/accounts:signUp?key=fake-api-key`, {
    method: "POST",
    body: { email, password: "FinAI-Emulator-Test-Password-2026!", returnSecureToken: true },
  });
  assert.equal(result.ok, true, `Auth emulator sign-up failed: ${JSON.stringify(result.data)}`);
  return { uid: result.data.localId, token: result.data.idToken };
}

function businessDocument(uid, { status = "active", expired = false } = {}) {
  const now = Date.now();
  return {
    id: uid,
    name: "FinAI Callable Test Business",
    currency: "KES",
    currencyLocked: false,
    ownerId: uid,
    createdAt: new Date(now).toISOString(),
    subscription: {
      planId: status === "active" ? "starter" : "trial",
      status,
      trialStartedAt: new Date(now - 60_000),
      trialEndsAt: new Date(expired ? now - 86_400_000 : now + 86_400_000),
      updatedAt: new Date(now).toISOString(),
    },
  };
}

async function seedBusiness(user, options = {}) {
  const result = await request(`${firestoreBase}/businesses?documentId=${encodeURIComponent(user.uid)}`, {
    method: "POST", token: "owner", body: { fields: fields(businessDocument(user.uid, options)) },
  });
  assert.equal(result.ok, true, `Business fixture seed failed: ${JSON.stringify(result.data)}`);
}

async function seedContact(user, collection, id, name) {
  const result = await request(`${firestoreBase}/businesses/${user.uid}/${collection}?documentId=${id}`, {
    method: "POST", token: "owner",
    body: { fields: fields({ id, businessId: user.uid, name, balance: 0, accountRevision: 0 }) },
  });
  assert.equal(result.ok, true, `${collection} fixture seed failed: ${JSON.stringify(result.data)}`);
}

async function invoke(user, name, data) {
  const result = await request(`${functionsBase}/${name}`, {
    method: "POST", token: user.token, body: { data },
  });
  return {
    ...result,
    value: result.data?.result,
    error: result.data?.error,
  };
}

async function createProduct(user, {
  id = `product-${sequence}`,
  unit = "pcs",
  quantity = 5,
  costPrice = 40,
  sellingPrice = 75,
  barcode,
} = {}) {
  const result = await invoke(user, "createProduct", {
    id,
    name: "Test Product",
    sku: `SKU-${id}`,
    category: "General",
    unit,
    costPrice,
    sellingPrice,
    quantity,
    reorderLevel: 1,
    isActive: true,
    ...(barcode ? { barcode } : {}),
    expectedCurrency: "KES",
  });
  assert.equal(result.ok, true, `Callable createProduct failed: ${JSON.stringify(result.data)}`);
  return result.value;
}

async function getDocument(path) {
  const response = await request(`${firestoreBase}/${path}`, { token: "owner" });
  assert.equal(response.ok, true, `Firestore read failed for ${path}: ${JSON.stringify(response.data)}`);
  return decodeFields(response.data.fields);
}

async function listDocuments(path) {
  const response = await request(`${firestoreBase}/${path}`, { token: "owner" });
  assert.equal(response.ok, true, `Firestore list failed for ${path}: ${JSON.stringify(response.data)}`);
  return response.data.documents ?? [];
}

before(async () => {
  for (const [name, host] of [["Firestore", firestoreHost], ["Auth", authHost], ["Functions", functionsHost]]) {
    try {
      await fetch(`http://${host}/`);
    } catch {
      throw new Error(`${name} emulator is not reachable at ${host}. Run npm run test:emulator.`);
    }
  }
});

test("product creation is idempotent and rejects normalized legacy SKU/barcode duplicates", async () => {
  const owner = await createUser();
  await seedBusiness(owner);

  const payload = {
    id: "idempotent-product",
    name: "Idempotent Product",
    sku: "IDEMPOTENT-SKU",
    barcode: "IDEMPOTENT-BARCODE",
    category: "General",
    unit: "pcs",
    costPrice: 10,
    sellingPrice: 15,
    quantity: 2,
    reorderLevel: 1,
    isActive: true,
    expectedCurrency: "KES",
  };
  const first = await invoke(owner, "createProduct", payload);
  assert.equal(first.ok, true, `createProduct failed: ${JSON.stringify(first.data)}`);
  const retry = await invoke(owner, "createProduct", payload);
  assert.equal(retry.ok, true, `Idempotent product retry failed: ${JSON.stringify(retry.data)}`);
  assert.equal(retry.value.id, first.value.id);
  assert.equal((await listDocuments(`businesses/${owner.uid}/stockMovements`)).length, 1,
    "A retry must not create a second opening-stock movement.");

  const changedPayload = await invoke(owner, "createProduct", { ...payload, sellingPrice: 16 });
  assert.equal(changedPayload.ok, false, "Reusing a product ID with different data must be rejected.");

  const legacyProduct = {
    id: "legacy-normalized-product",
    businessId: owner.uid,
    name: "Legacy Product",
    sku: "Legacy-SKU",
    barcode: "Legacy-Barcode",
    category: "General",
    unit: "pcs",
    costPrice: 2,
    sellingPrice: 3,
    quantity: 0,
    reorderLevel: 0,
    isActive: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const seeded = await request(`${firestoreBase}/businesses/${owner.uid}/products?documentId=${legacyProduct.id}`, {
    method: "POST", token: "owner", body: { fields: fields(legacyProduct) },
  });
  assert.equal(seeded.ok, true, `Legacy fixture seed failed: ${JSON.stringify(seeded.data)}`);

  const normalizedSku = await invoke(owner, "createProduct", {
    ...payload, id: "normalized-sku-duplicate", sku: "legacy-sku", barcode: "another-barcode",
  });
  assert.equal(normalizedSku.ok, false, "SKU uniqueness should be case-insensitive for legacy rows.");
  assert.match(normalizedSku.error?.message ?? "", /SKU is already in use/i);

  const normalizedBarcode = await invoke(owner, "createProduct", {
    ...payload, id: "normalized-barcode-duplicate", sku: "another-sku", barcode: "legacy-barcode",
  });
  assert.equal(normalizedBarcode.ok, false, "Barcode uniqueness should be case-insensitive for legacy rows.");
  assert.match(normalizedBarcode.error?.message ?? "", /barcode is already assigned/i);
});

test("server product indexes prevent duplicate SKUs and barcodes", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  await createProduct(owner, { id: "indexed-product", barcode: "1234567890123" });

  const duplicateSku = await invoke(owner, "createProduct", {
    id: "duplicate-sku-product", name: "Duplicate SKU", sku: "SKU-indexed-product", category: "General",
    unit: "pcs", costPrice: 1, sellingPrice: 2, quantity: 0, reorderLevel: 0,
    isActive: true, barcode: "DIFFERENT-BARCODE", expectedCurrency: "KES",
  });
  assert.equal(duplicateSku.ok, false);
  assert.match(duplicateSku.error?.message ?? "", /SKU is already in use/i);

  const duplicateBarcode = await invoke(owner, "createProduct", {
    id: "duplicate-barcode-product", name: "Duplicate Barcode", sku: "UNIQUE-SKU-2", category: "General",
    unit: "pcs", costPrice: 1, sellingPrice: 2, quantity: 0, reorderLevel: 0,
    isActive: true, barcode: "1234567890123", expectedCurrency: "KES",
  });
  assert.equal(duplicateBarcode.ok, false);
  assert.match(duplicateBarcode.error?.message ?? "", /barcode is already assigned/i);
});

test("product edits atomically move SKU and barcode index locks", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  const original = await createProduct(owner, { id: "reindexed-product", barcode: "OLD-CODE" });

  const updated = await invoke(owner, "updateProduct", {
    id: original.id,
    name: original.name,
    sku: "SKU-RENAMED",
    barcode: "NEW-CODE",
    category: original.category,
    unit: original.unit,
    costPrice: original.costPrice,
    sellingPrice: original.sellingPrice,
    quantity: original.quantity,
    reorderLevel: original.reorderLevel,
    isActive: true,
    expectedQuantity: original.quantity,
    expectedCurrency: "KES",
  });
  assert.equal(updated.ok, true, `updateProduct failed: ${JSON.stringify(updated.data)}`);

  const canReuseOldIdentifiers = await invoke(owner, "createProduct", {
    id: "old-identifiers-reused", name: "Old Identifiers Reused", sku: "SKU-reindexed-product", barcode: "OLD-CODE",
    category: "General", unit: "pcs", costPrice: 1, sellingPrice: 2, quantity: 0,
    reorderLevel: 0, isActive: true, expectedCurrency: "KES",
  });
  assert.equal(canReuseOldIdentifiers.ok, true, `Old identifiers should be released: ${JSON.stringify(canReuseOldIdentifiers.data)}`);
});

test("trusted callable creates opening stock and records a sale from server prices atomically", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  const product = await createProduct(owner, { id: "sale-product" });
  assert.equal(product.quantity, 5);
  assert.equal(product.costPrice, 40);

  const payload = {
    id: "sale-request-1",
    invoiceNumber: "INV-CALLABLE-001",
    items: [{ productId: "sale-product", quantity: 2, unitPrice: 0.01 }],
    discount: 0,
    taxRate: 0,
    paymentMethod: "cash",
    amountPaid: 150,
    expectedCurrency: "KES",
  };
  const sale = await invoke(owner, "recordSale", payload);
  assert.equal(sale.ok, true, `recordSale failed: ${JSON.stringify(sale.data)}`);
  assert.equal(sale.value.total, 150, "Client-supplied unit price must not override the product's server price.");
  assert.equal(sale.value.items[0].unitPrice, 75);

  const retried = await invoke(owner, "recordSale", payload);
  assert.equal(retried.ok, true, `Idempotent retry failed: ${JSON.stringify(retried.data)}`);
  assert.equal(retried.value.id, sale.value.id);

  const productAfter = await getDocument(`businesses/${owner.uid}/products/sale-product`);
  assert.equal(productAfter.quantity, 3, "A repeated callable request must not reduce stock twice.");
  const saleMovements = await listDocuments(`businesses/${owner.uid}/stockMovements`);
  assert.equal(saleMovements.length, 2, "Opening stock and one sale movement should exist.");
  const savedSale = await getDocument(`businesses/${owner.uid}/sales/sale-request-1`);
  assert.equal(savedSale.stockMovementIds.length, 1);

  const reusedId = await invoke(owner, "recordSale", { ...payload, items: [{ productId: "sale-product", quantity: 1 }] });
  assert.equal(reusedId.ok, false);
  assert.match(reusedId.error?.message ?? "", /different request|already been used/i);
});

test("trusted purchase allocates invoice discount and updates weighted-average cost atomically", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  await createProduct(owner, { id: "purchase-product", quantity: 5, costPrice: 40 });

  const payload = {
    id: "purchase-request-1",
    invoiceNumber: "SUP-INV-001",
    items: [{ productId: "purchase-product", quantity: 5, unitCost: 60 }],
    discount: 30,
    taxRate: 0,
    paymentMethod: "cash",
    amountPaid: 270,
    expectedCurrency: "KES",
  };
  const purchase = await invoke(owner, "recordPurchase", payload);
  assert.equal(purchase.ok, true, `recordPurchase failed: ${JSON.stringify(purchase.data)}`);
  assert.equal(purchase.value.items[0].effectiveUnitCost, 54);
  assert.equal(purchase.value.total, 270);

  const retry = await invoke(owner, "recordPurchase", payload);
  assert.equal(retry.ok, true, `Idempotent purchase retry failed: ${JSON.stringify(retry.data)}`);
  const productAfter = await getDocument(`businesses/${owner.uid}/products/purchase-product`);
  assert.equal(productAfter.quantity, 10);
  assert.equal(productAfter.costPrice, 47);
  const movements = await listDocuments(`businesses/${owner.uid}/stockMovements`);
  assert.equal(movements.length, 2);

  const changedRetry = await invoke(owner, "recordPurchase", { ...payload, items: [{ productId: "purchase-product", quantity: 4, unitCost: 60 }] });
  assert.equal(changedRetry.ok, false);
  assert.match(changedRetry.error?.message ?? "", /different request|already been used/i);
});

test("account payments recheck outstanding balance and are idempotent", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  await createProduct(owner, { id: "credit-product" });
  await seedContact(owner, "customers", "customer-one", "Test Customer");

  const firstSale = await invoke(owner, "recordSale", {
    id: "credit-sale-1",
    invoiceNumber: "INV-CREDIT-001",
    customerId: "customer-one",
    items: [{ productId: "credit-product", quantity: 1 }],
    discount: 0,
    taxRate: 0,
    paymentMethod: "credit",
    amountPaid: 0,
    expectedCurrency: "KES",
  });
  assert.equal(firstSale.ok, true, `First credit sale failed: ${JSON.stringify(firstSale.data)}`);
  const secondSale = await invoke(owner, "recordSale", {
    id: "credit-sale-2",
    invoiceNumber: "INV-CREDIT-002",
    customerId: "customer-one",
    items: [{ productId: "credit-product", quantity: 1 }],
    discount: 0,
    taxRate: 0,
    paymentMethod: "credit",
    amountPaid: 0,
    expectedCurrency: "KES",
  });
  assert.equal(secondSale.ok, true, `Second credit sale failed: ${JSON.stringify(secondSale.data)}`);

  const paymentPayload = {
    id: "customer-payment-1",
    partyType: "customer",
    partyId: "customer-one",
    amount: 100,
    paymentMethod: "mpesa",
    reference: "MPESA-REF-001",
    expectedCurrency: "KES",
  };
  const payment = await invoke(owner, "recordAccountPayment", paymentPayload);
  assert.equal(payment.ok, true, `recordAccountPayment failed: ${JSON.stringify(payment.data)}`);
  assert.deepEqual(payment.value.allocations, [
    { invoiceId: "credit-sale-1", invoiceNumber: "INV-CREDIT-001", amount: 75 },
    { invoiceId: "credit-sale-2", invoiceNumber: "INV-CREDIT-002", amount: 25 },
  ]);
  assert.equal(payment.value.allocationMethod, "oldest-first");
  const retry = await invoke(owner, "recordAccountPayment", paymentPayload);
  assert.equal(retry.ok, true);
  assert.equal(retry.value.id, payment.value.id);
  const payments = await listDocuments(`businesses/${owner.uid}/payments`);
  assert.equal(payments.length, 1);

  const excessive = await invoke(owner, "recordAccountPayment", {
    ...paymentPayload,
    id: "customer-payment-too-large",
    amount: 100,
  });
  assert.equal(excessive.ok, false);
  assert.match(excessive.error?.message ?? "", /exceeds the outstanding/i);
});



test("expense postings use the actual local expense date and protect an open cash drawer from backdated cash entries", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
  const yesterdayDate = new Date(Date.now() - 86_400_000).toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });
  const account = await invoke(owner, "createFinancialAccount", {
    id: "expense-cash-account", name: "Expense Till", type: "cash", paymentMethod: "cash",
    openingBalance: 100, openingBalanceDate: today, expectedCurrency: "KES",
  });
  assert.equal(account.ok, true, `Cash account creation failed: ${JSON.stringify(account.data)}`);
  const opened = await invoke(owner, "openCashSession", {
    id: "expense-cash-session", accountId: "expense-cash-account", openingFloat: 100,
    note: "Open shift", expectedCurrency: "KES",
  });
  assert.equal(opened.ok, true, `Cash session open failed: ${JSON.stringify(opened.data)}`);

  const backdated = await invoke(owner, "recordExpense", {
    id: "backdated-cash-expense", amount: 20, merchant: "Yesterday Shop", category: "Supplies",
    date: yesterdayDate, paymentMethod: "cash", expectedCurrency: "KES",
  });
  assert.equal(backdated.ok, false, "Backdated cash expenses must not distort an active drawer's current-shift count.");

  const current = await invoke(owner, "recordExpense", {
    id: "current-cash-expense", amount: 10, merchant: "Today Shop", category: "Supplies",
    date: today, paymentMethod: "cash", expectedCurrency: "KES",
  });
  assert.equal(current.ok, true, `Current-day cash expense failed: ${JSON.stringify(current.data)}`);
  const entry = await getDocument(`businesses/${owner.uid}/financialAccounts/expense-cash-account/entries/source_expense_current-cash-expense`);
  assert.equal(entry.cashSessionId, "expense-cash-session");
  assert.equal(new Date(entry.effectiveAt).toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" }), today);

  const bankAccount = await invoke(owner, "createFinancialAccount", {
    id: "expense-bank-account", name: "Expense Bank", type: "bank", paymentMethod: "card",
    openingBalance: 1000, openingBalanceDate: today, expectedCurrency: "KES",
  });
  assert.equal(bankAccount.ok, true, `Bank account creation failed: ${JSON.stringify(bankAccount.data)}`);
  const bankExpense = await invoke(owner, "recordExpense", {
    id: "bank-expense-for-reconciliation", amount: 50, merchant: "Internet Provider", category: "Utilities",
    date: today, paymentMethod: "card", expectedCurrency: "KES",
  });
  assert.equal(bankExpense.ok, true, `Bank expense failed: ${JSON.stringify(bankExpense.data)}`);
  const bankStatement = await invoke(owner, "importBankStatement", {
    id: "expense-bank-statement", accountId: "expense-bank-account",
    statementOpeningBalance: 1000, statementClosingBalance: 950, expectedCurrency: "KES",
    lines: [{ postedAt: `${today}T23:59:59+03:00`, description: "Internet payment", amount: 50, direction: "out" }],
  });
  assert.equal(bankStatement.ok, true, `Expense bank statement import failed: ${JSON.stringify(bankStatement.data)}`);
  const match = await invoke(owner, "matchStatementLine", {
    lineId: bankStatement.value.lineIds[0], sourceType: "expense", sourceId: "bank-expense-for-reconciliation", expectedCurrency: "KES",
  });
  assert.equal(match.ok, true, `Expense statement match failed: ${JSON.stringify(match.data)}`);
  const finalized = await invoke(owner, "finalizeStatementReconciliation", { importId: "expense-bank-statement", expectedCurrency: "KES" });
  assert.equal(finalized.ok, true, `Expense statement reconciliation failed: ${JSON.stringify(finalized.data)}`);
  assert.equal(finalized.value.bookClosingBalance, 950);
  assert.equal(finalized.value.reconciliationStatus, "reconciled");
});

test("cash drawer sessions tag movements and post closing over-short variance to the cashbook", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  const account = await invoke(owner, "createFinancialAccount", {
    id: "cash-account-main", name: "Main Till", type: "cash", paymentMethod: "cash",
    openingBalance: 100, openingBalanceDate: "2026-12-01", expectedCurrency: "KES",
  });
  assert.equal(account.ok, true, `Financial account creation failed: ${JSON.stringify(account.data)}`);

  const mismatch = await invoke(owner, "openCashSession", {
    id: "cash-session-mismatch", accountId: "cash-account-main", openingFloat: 90,
    note: "Should be blocked", expectedCurrency: "KES",
  });
  assert.equal(mismatch.ok, false, "Opening float must match the ledger balance.");

  const opened = await invoke(owner, "openCashSession", {
    id: "cash-session-main", accountId: "cash-account-main", openingFloat: 100,
    note: "Morning float", expectedCurrency: "KES",
  });
  assert.equal(opened.ok, true, `Cash session failed to open: ${JSON.stringify(opened.data)}`);

  await createProduct(owner, { id: "cash-session-product", quantity: 5, costPrice: 20, sellingPrice: 75 });
  const sale = await invoke(owner, "recordSale", {
    id: "cash-session-sale", invoiceNumber: "INV-CASH-SESSION", items: [{ productId: "cash-session-product", quantity: 1 }],
    discount: 0, taxRate: 0, paymentMethod: "cash", amountPaid: 75, expectedCurrency: "KES",
  });
  assert.equal(sale.ok, true, `Cash sale failed: ${JSON.stringify(sale.data)}`);

  const accountEntry = await getDocument(`businesses/${owner.uid}/financialAccounts/cash-account-main/entries/source_sale_cash-session-sale`);
  assert.equal(accountEntry.cashSessionId, "cash-session-main", "Cash flow should be assigned to the open drawer session.");

  const closed = await invoke(owner, "closeCashSession", {
    id: "cash-session-main", closingCounted: 170, note: "Five shillings short", expectedCurrency: "KES",
  });
  assert.equal(closed.ok, true, `Cash session failed to close: ${JSON.stringify(closed.data)}`);
  assert.equal(closed.value.expectedClosing, 175);
  assert.equal(closed.value.variance, -5);
  assert.ok(closed.value.varianceEntryId, "A non-zero variance must create a cashbook adjustment.");

  const savedAccount = await getDocument(`businesses/${owner.uid}/financialAccounts/cash-account-main`);
  assert.equal(savedAccount.currentBalance, 170, "Cashbook balance should agree with the physical closing count after variance posting.");
  const varianceEntry = await getDocument(`businesses/${owner.uid}/financialAccounts/cash-account-main/entries/${closed.value.varianceEntryId}`);
  assert.equal(varianceEntry.entryType, "cash-over-short");
  assert.equal(varianceEntry.direction, "out");
  assert.equal(varianceEntry.amount, 5);

  const retry = await invoke(owner, "closeCashSession", {
    id: "cash-session-main", closingCounted: 170, note: "Five shillings short", expectedCurrency: "KES",
  });
  assert.equal(retry.ok, true, "Closing the same session with the same count should be idempotent.");
  assert.equal((await listDocuments(`businesses/${owner.uid}/financialAccounts/cash-account-main/entries`)).length, 3,
    "Opening balance, cash sale and one variance entry should exist.");
});

test("bank statement reconciliation compares statement close with effective-dated cashbook and is idempotent", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  const account = await invoke(owner, "createFinancialAccount", {
    id: "bank-account-main", name: "Main Bank", type: "bank", paymentMethod: "card",
    openingBalance: 1000, openingBalanceDate: "2026-12-01", expectedCurrency: "KES",
  });
  assert.equal(account.ok, true, `Bank account creation failed: ${JSON.stringify(account.data)}`);

  const date = new Date().toISOString().slice(0, 10);
  const postedAt = `${date}T23:59:59.000Z`;
  const imported = await invoke(owner, "importBankStatement", {
    id: "bank-statement-1", accountId: "bank-account-main",
    statementOpeningBalance: 1000, statementClosingBalance: 1100, expectedCurrency: "KES",
    lines: [{ postedAt, description: "Unrecorded deposit", amount: 100, direction: "in", externalReference: "BANK-REF-1" }],
  });
  assert.equal(imported.ok, true, `Statement import failed: ${JSON.stringify(imported.data)}`);
  assert.equal(imported.value.closingVariance, 0);

  const cashAccount = await invoke(owner, "createFinancialAccount", {
    id: "cash-account-statement-test", name: "Physical Till", type: "cash", paymentMethod: "cash",
    openingBalance: 0, openingBalanceDate: date, expectedCurrency: "KES",
  });
  assert.equal(cashAccount.ok, true, `Cash account creation failed: ${JSON.stringify(cashAccount.data)}`);
  const cashImportForCashDrawer = await invoke(owner, "importBankStatement", {
    id: "invalid-cash-statement", accountId: "cash-account-statement-test",
    statementOpeningBalance: 0, statementClosingBalance: 1, expectedCurrency: "KES",
    lines: [{ postedAt, description: "Physical till is not a bank statement", amount: 1, direction: "in" }],
  });
  assert.equal(cashImportForCashDrawer.ok, false, "Statement imports must reject physical cash drawer accounts.");

  const lineId = imported.value.lineIds[0];
  const adjustment = await invoke(owner, "recordStatementAdjustment", {
    lineId, reason: "Deposit confirmed on bank statement", expectedCurrency: "KES",
  });
  assert.equal(adjustment.ok, true, `Statement adjustment failed: ${JSON.stringify(adjustment.data)}`);

  const finalized = await invoke(owner, "finalizeStatementReconciliation", { importId: "bank-statement-1", expectedCurrency: "KES" });
  assert.equal(finalized.ok, true, `Statement finalization failed: ${JSON.stringify(finalized.data)}`);
  assert.equal(finalized.value.bookClosingBalance, 1100);
  assert.equal(finalized.value.reconciliationVariance, 0);
  assert.equal(finalized.value.reconciliationStatus, "reconciled");

  const savedImport = await getDocument(`businesses/${owner.uid}/statementImports/bank-statement-1`);
  assert.equal(savedImport.reconciliationStatus, "reconciled");
  const repeated = await invoke(owner, "finalizeStatementReconciliation", { importId: "bank-statement-1", expectedCurrency: "KES" });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.value.finalizedAt, finalized.value.finalizedAt, "Finalization retry should return the original reconciliation record.");
});

test("sales returns create credit notes, restore stock and preserve append-only invoice history", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  const product = await createProduct(owner, { id: "return-product", quantity: 2, costPrice: 40, sellingPrice: 75 });
  await seedContact(owner, "customers", "return-customer", "Return Customer");

  const sale = await invoke(owner, "recordSale", {
    id: "return-sale", invoiceNumber: "INV-RETURN-001", customerId: "return-customer",
    items: [{ productId: product.id, quantity: 2 }], discount: 0, taxRate: 0,
    paymentMethod: "credit", amountPaid: 0, expectedCurrency: "KES",
  });
  assert.equal(sale.ok, true, `Credit sale failed: ${JSON.stringify(sale.data)}`);

  const returned = await invoke(owner, "recordSalesReturn", {
    id: "sales-return-1", saleId: "return-sale", items: [{ productId: product.id, quantity: 2 }],
    refundAmount: 0, refundMethod: "credit-note", reason: "Customer returned unopened items", expectedCurrency: "KES",
  });
  assert.equal(returned.ok, true, `Sales return failed: ${JSON.stringify(returned.data)}`);
  assert.equal(returned.value.returnAmount, 150);
  assert.equal(returned.value.creditNoteAmount, 150);

  const productAfter = await getDocument(`businesses/${owner.uid}/products/${product.id}`);
  assert.equal(productAfter.quantity, 2, "Returned stock should be restored atomically.");
  const credits = await listDocuments(`businesses/${owner.uid}/creditNotes`);
  assert.equal(credits.length, 1);

  const settledByCredit = await invoke(owner, "recordAccountPayment", {
    id: "payment-after-credit-note", partyType: "customer", partyId: "return-customer",
    amount: 1, paymentMethod: "mpesa", expectedCurrency: "KES",
  });
  assert.equal(settledByCredit.ok, false, "Credit note must reduce the original invoice balance.");

  const reversed = await invoke(owner, "reverseInvoice", { invoiceType: "sale", invoiceId: "return-sale", reason: "Full customer return", expectedCurrency: "KES" });
  assert.equal(reversed.ok, true, `Invoice reversal failed: ${JSON.stringify(reversed.data)}`);
  const savedSale = await getDocument(`businesses/${owner.uid}/sales/return-sale`);
  assert.ok(savedSale.reversedAt);

  const moreReturns = await invoke(owner, "recordSalesReturn", {
    id: "sales-return-after-reversal", saleId: "return-sale", items: [{ productId: product.id, quantity: 1 }],
    refundAmount: 0, refundMethod: "credit-note", reason: "Attempt after reversal", expectedCurrency: "KES",
  });
  assert.equal(moreReturns.ok, false, "A reversed invoice must reject subsequent returns.");

  const events = await listDocuments(`businesses/${owner.uid}/auditEvents`);
  const actions = events.map((document) => decodeFields(document.fields).action);
  assert.ok(actions.includes("sales-return.recorded"));
  assert.ok(actions.includes("invoice.reversed"));
});

test("sales returns use prior trusted return quantities to allocate invoice cents cumulatively", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  await seedContact(owner, "customers", "fractional-return-customer", "Fractional Return Customer");
  const product = await createProduct(owner, { id: "fractional-return-product", quantity: 3, costPrice: 0.01, sellingPrice: 0.0333 });
  const sale = await invoke(owner, "recordSale", {
    id: "fractional-return-sale", invoiceNumber: "INV-RETURN-CENTS", customerId: "fractional-return-customer",
    items: [{ productId: product.id, quantity: 3 }], discount: 0, taxRate: 0,
    paymentMethod: "credit", amountPaid: 0, expectedCurrency: "KES",
  });
  assert.equal(sale.ok, true, `Fractional-value sale failed: ${JSON.stringify(sale.data)}`);
  assert.equal(sale.value.total, 0.10);
  const returnAmounts = [];
  for (let index = 1; index <= 3; index += 1) {
    const returned = await invoke(owner, "recordSalesReturn", {
      id: `fractional-sales-return-${index}`, saleId: "fractional-return-sale",
      items: [{ productId: product.id, quantity: 1 }], refundAmount: 0,
      refundMethod: "credit-note", reason: `Partial customer return ${index}`, expectedCurrency: "KES",
    });
    assert.equal(returned.ok, true, `Sales return ${index} failed: ${JSON.stringify(returned.data)}`);
    returnAmounts.push(returned.value.returnAmount);
  }
  assert.equal(returnAmounts.reduce((sum, amount) => sum + amount, 0), 0.10,
    "Partial sales returns must cumulatively credit exactly the original invoice amount.");
  assert.equal((await getDocument(`businesses/${owner.uid}/products/${product.id}`)).quantity, 3);
});

test("purchase returns restore supplier-side credit and cumulatively allocate partial-return cents", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  await seedContact(owner, "suppliers", "return-supplier", "Return Supplier");
  const product = await createProduct(owner, { id: "supplier-return-product", quantity: 0, costPrice: 0, sellingPrice: 1 });

  const purchase = await invoke(owner, "recordPurchase", {
    id: "supplier-return-purchase", invoiceNumber: "SUP-RETURN-001", supplierId: "return-supplier",
    items: [{ productId: product.id, quantity: 3, unitCost: 0.0333 }],
    discount: 0, taxRate: 0, paymentMethod: "credit", amountPaid: 0, expectedCurrency: "KES",
  });
  assert.equal(purchase.ok, true, `Supplier purchase failed: ${JSON.stringify(purchase.data)}`);
  assert.equal(purchase.value.total, 0.10);

  const amounts = [];
  for (let index = 1; index <= 3; index += 1) {
    const returned = await invoke(owner, "recordPurchaseReturn", {
      id: `supplier-return-${index}`, purchaseId: "supplier-return-purchase",
      items: [{ productId: product.id, quantity: 1 }], refundAmount: 0,
      refundMethod: "credit-note", reason: `Partial supplier return ${index}`, expectedCurrency: "KES",
    });
    assert.equal(returned.ok, true, `Purchase return ${index} failed: ${JSON.stringify(returned.data)}`);
    amounts.push(returned.value.returnAmount);
  }
  assert.equal(amounts.reduce((sum, amount) => sum + amount, 0), 0.10,
    "Partial supplier returns must sum exactly to the original invoice line amount.");

  const productAfter = await getDocument(`businesses/${owner.uid}/products/${product.id}`);
  assert.equal(productAfter.quantity, 0, "Supplier-returned inventory must be removed atomically.");
  const creditNotes = await listDocuments(`businesses/${owner.uid}/creditNotes`);
  assert.equal(creditNotes.length, 3);
  assert.equal(creditNotes.reduce((sum, document) => sum + Number(decodeFields(document.fields).amount), 0), 0.10);
  const movements = await listDocuments(`businesses/${owner.uid}/stockMovements`);
  assert.equal(movements.length, 4, "One purchase receipt and three purchase returns must remain in the stock audit trail.");
});

test("stock adjustment is atomic and rejects a reused id with a different payload", async () => {
  const owner = await createUser();
  await seedBusiness(owner);
  await createProduct(owner, { id: "adjust-product", quantity: 5 });

  const payload = {
    id: "adjustment-request-1",
    productId: "adjust-product",
    type: "adjustment",
    quantity: 1,
    direction: "increase",
    note: "Verified physical count",
    expectedCurrency: "KES",
  };
  const adjustment = await invoke(owner, "adjustStock", payload);
  assert.equal(adjustment.ok, true, `adjustStock failed: ${JSON.stringify(adjustment.data)}`);
  assert.equal(adjustment.value.previousQuantity, 5);
  assert.equal(adjustment.value.newQuantity, 6);

  const retry = await invoke(owner, "adjustStock", payload);
  assert.equal(retry.ok, true);
  const productAfter = await getDocument(`businesses/${owner.uid}/products/adjust-product`);
  assert.equal(productAfter.quantity, 6);

  const changedRetry = await invoke(owner, "adjustStock", { ...payload, quantity: 2 });
  assert.equal(changedRetry.ok, false);
  assert.match(changedRetry.error?.message ?? "", /different request|already been used/i);
});

test("expired subscription blocks trusted transactions even though the Admin SDK bypasses Firestore rules", async () => {
  const owner = await createUser();
  await seedBusiness(owner, { status: "trialing", expired: true });
  const result = await invoke(owner, "createProduct", {
    id: "blocked-product", name: "Blocked", sku: "BLOCKED", category: "General",
    unit: "pcs", costPrice: 1, sellingPrice: 2, quantity: 0, reorderLevel: 0,
    isActive: true, expectedCurrency: "KES",
  });
  assert.equal(result.ok, false);
  assert.match(result.error?.message ?? "", /subscription is not active/i);
  const read = await request(`${firestoreBase}/businesses/${owner.uid}/products/blocked-product`, { token: "owner" });
  assert.equal(read.status, 404, "A failed transaction must not leave a product document behind.");
});
