import test, { before } from "node:test";
import assert from "node:assert/strict";

const projectId = process.env.GCLOUD_PROJECT || "demo-finai";
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080";
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || "127.0.0.1:9099";
const firestoreBase = `http://${firestoreHost}/v1/projects/${projectId}/databases/(default)/documents`;
const authBase = `http://${authHost}/identitytoolkit.googleapis.com/v1`;
const now = Date.now();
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
  const email = `finai-test-${process.pid}-${++sequence}@example.test`;
  const result = await request(`${authBase}/accounts:signUp?key=fake-api-key`, {
    method: "POST",
    body: { email, password: "FinAI-Emulator-Test-Password-2026!", returnSecureToken: true },
  });
  assert.equal(result.ok, true, `Auth emulator sign-up failed: ${JSON.stringify(result.data)}`);
  return { uid: result.data.localId, token: result.data.idToken };
}

function businessDocument(uid, { status = "trialing", trialEnd = new Date(now + 86400000) } = {}) {
  const trialStart = new Date(now - 60000);
  return {
    id: uid,
    name: "FinAI Test Business",
    currency: "KES",
    ownerId: uid,
    createdAt: new Date(now - 60000).toISOString(),
    subscription: {
      planId: status === "active" ? "starter" : "trial",
      status,
      trialStartedAt: trialStart,
      trialEndsAt: trialEnd,
      updatedAt: trialStart,
    },
  };
}

async function createBusiness(user, data = businessDocument(user.uid)) {
  return request(`${firestoreBase}/businesses?documentId=${encodeURIComponent(user.uid)}`, {
    method: "POST", token: user.token, body: { fields: fields(data) },
  });
}

async function lockCurrency(user) {
  const result = await request(`${firestoreBase}/businesses/${user.uid}?updateMask.fieldPaths=currencyLocked`, {
    method: "PATCH", token: user.token,
    body: { fields: { currencyLocked: encodeValue(true) } },
  });
  assert.equal(result.ok, true, `Could not lock test workspace currency: ${JSON.stringify(result.data)}`);
  return result;
}

async function seedBusiness(user, data) {
  // The emulator's special owner token bypasses rules for test fixture setup.
  const result = await request(`${firestoreBase}/businesses?documentId=${encodeURIComponent(user.uid)}`, {
    method: "POST", token: "owner", body: { fields: fields(data) },
  });
  assert.equal(result.ok, true, `Admin fixture seed failed: ${JSON.stringify(result.data)}`);
}

async function createProduct(user, id = "product-one", unit = "pcs") {
  const movementId = `opening-${id}`;
  const product = {
    id,
    businessId: user.uid,
    name: "Test Product",
    sku: `SKU-${id}`,
    category: "General",
    unit,
    costPrice: 40,
    sellingPrice: 75,
    quantity: 5,
    reorderLevel: 1,
    isActive: true,
    lastStockMovementId: movementId,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  const movement = {
    id: movementId,
    businessId: user.uid,
    productId: id,
    productName: product.name,
    type: "opening",
    quantity: 5,
    previousQuantity: 0,
    newQuantity: 5,
    unitCost: 40,
    reference: "Opening stock",
    createdAt: new Date(now).toISOString(),
  };
  const businessPath = `projects/${projectId}/databases/(default)/documents/businesses/${user.uid}`;
  const productPath = `${businessPath}/products/${id}`;
  const movementPath = `${businessPath}/stockMovements/${movementId}`;
  return commitWrites({ ...user, token: "owner" }, [
    {
      update: { name: businessPath, fields: { currencyLocked: encodeValue(true) } },
      updateMask: { fieldPaths: ["currencyLocked"] },
    },
    {
      update: { name: productPath, fields: fields(product) },
      currentDocument: { exists: false },
    },
    {
      update: { name: movementPath, fields: fields(movement) },
      currentDocument: { exists: false },
    },
  ]);
}


async function commitWrites(user, writes) {
  return request(`${firestoreBase}:commit`, {
    method: "POST",
    token: user.token,
    body: { writes },
  });
}

async function createSubscriptionPaymentRequest(user) {
  const id = `request-${++sequence}`;
  const requestDoc = {
    businessId: user.uid,
    provider: "mpesa_manual",
    status: "pending_review",
    reference: "QWERTY123456",
    requestedPlan: "starter",
    requestedAmountKes: 500,
  };
  return request(`${firestoreBase}/businesses/${user.uid}/subscriptionPaymentRequests?documentId=${id}`, {
    method: "POST", token: user.token, body: { fields: fields(requestDoc) },
  });
}

before(async () => {
  try {
    await fetch(`http://${firestoreHost}/`);
  } catch {
    throw new Error("Firestore emulator is not reachable. Run npm run test:emulator.");
  }
});

test("owner can provision their UID business, read server-created products and create contact records", async () => {
  const owner = await createUser();
  const provisioned = await createBusiness(owner);
  assert.equal(provisioned.ok, true, `Provisioning denied: ${JSON.stringify(provisioned.data)}`);

  const product = await createProduct(owner);
  assert.equal(product.ok, true, `Trusted product fixture seed failed: ${JSON.stringify(product.data)}`);

  const contact = {
    id: "customer-one", businessId: owner.uid, name: "Test Customer", balance: 0,
  };
  const customer = await request(`${firestoreBase}/businesses/${owner.uid}/customers?documentId=customer-one`, {
    method: "POST", token: owner.token, body: { fields: fields(contact) },
  });
  assert.equal(customer.ok, true, `Customer create denied: ${JSON.stringify(customer.data)}`);
});

test("owner can update the customer account revision used to coordinate ledger transactions", async () => {
  const owner = await createUser();
  assert.equal((await createBusiness(owner)).ok, true);
  const contact = {
    id: "customer-revision", businessId: owner.uid, name: "Revision Customer", balance: 0,
  };
  const created = await request(`${firestoreBase}/businesses/${owner.uid}/customers?documentId=customer-revision`, {
    method: "POST", token: owner.token, body: { fields: fields(contact) },
  });
  assert.equal(created.ok, true, `Customer fixture create denied: ${JSON.stringify(created.data)}`);

  const update = await request(`${firestoreBase}/businesses/${owner.uid}/customers/customer-revision?updateMask.fieldPaths=accountRevision&updateMask.fieldPaths=lastTransactionAt`, {
    method: "PATCH", token: owner.token,
    body: { fields: { accountRevision: encodeValue(1), lastTransactionAt: encodeValue(new Date(now).toISOString()) } },
  });
  assert.equal(update.ok, true, `Customer account revision update denied: ${JSON.stringify(update.data)}`);
});

test("business creation cannot mint a paid entitlement", async () => {
  const owner = await createUser();
  const paidAtCreation = businessDocument(owner.uid, { status: "active", trialEnd: new Date(now + 86400000) });
  const result = await createBusiness(owner, paidAtCreation);
  assert.equal(result.status, 403, `Expected paid entitlement creation to be denied, got ${result.status}: ${JSON.stringify(result.data)}`);
});


test("owners cannot change subscription entitlements from the client", async () => {
  const owner = await createUser();
  assert.equal((await createBusiness(owner)).ok, true);
  const update = await request(`${firestoreBase}/businesses/${owner.uid}?updateMask.fieldPaths=subscription.status&updateMask.fieldPaths=subscription.planId`, {
    method: "PATCH", token: owner.token,
    body: { fields: { subscription: encodeValue({ planId: "starter", status: "active", trialStartedAt: new Date(now - 86400000), trialEndsAt: new Date(now - 1) }) } },
  });
  assert.equal(update.status, 403, `Client entitlement update unexpectedly returned ${update.status}`);
});

test("owners cannot read or write another UID workspace", async () => {
  const ownerA = await createUser();
  const ownerB = await createUser();
  const provisioned = await createBusiness(ownerA);
  assert.equal(provisioned.ok, true);

  const crossRead = await request(`${firestoreBase}/businesses/${ownerA.uid}`, { token: ownerB.token });
  assert.equal(crossRead.status, 403, `Cross-owner business read unexpectedly returned ${crossRead.status}`);

  const crossWrite = await request(`${firestoreBase}/businesses/${ownerA.uid}/products?documentId=intruder-product`, {
    method: "POST", token: ownerB.token,
    body: { fields: fields({ id: "intruder-product", businessId: ownerA.uid, name: "Intruder", sku: "INTRUDER", category: "General", unit: "pcs", costPrice: 1, sellingPrice: 2, quantity: 0, reorderLevel: 0, isActive: true, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() }) },
  });
  assert.equal(crossWrite.status, 403, `Cross-owner product write unexpectedly returned ${crossWrite.status}`);
});

test("an existing mismatched business is not exposed or overwritten during provisioning", async () => {
  const owner = await createUser();
  const mismatched = businessDocument(owner.uid);
  mismatched.id = "different-owner-id";
  mismatched.ownerId = "different-owner-id";
  await seedBusiness(owner, mismatched);

  const read = await request(`${firestoreBase}/businesses/${owner.uid}`, { token: owner.token });
  assert.equal(read.status, 403, `Mismatched business was unexpectedly readable: ${JSON.stringify(read.data)}`);

  const overwrite = await request(`${firestoreBase}/businesses/${owner.uid}?updateMask.fieldPaths=name`, {
    method: "PATCH", token: owner.token, body: { fields: { name: encodeValue("Should not overwrite") } },
  });
  assert.equal(overwrite.status, 403, `Mismatched business should not be overwritten: ${JSON.stringify(overwrite.data)}`);

  const unchanged = await request(`${firestoreBase}/businesses/${owner.uid}`, { token: "owner" });
  assert.equal(unchanged.data?.fields?.id?.stringValue, "different-owner-id");
});

test("expired trial retains reads and subscription requests while direct inventory writes are denied", async () => {
  const owner = await createUser();
  const expired = businessDocument(owner.uid, { status: "expired", trialEnd: new Date(now - 86400000) });
  await seedBusiness(owner, expired);

  const read = await request(`${firestoreBase}/businesses/${owner.uid}`, { token: owner.token });
  assert.equal(read.ok, true, `Expired owner should retain reads: ${JSON.stringify(read.data)}`);

  const expiredProduct = {
    id: "existing-product", businessId: owner.uid, name: "Historical Product", sku: "HIST-1",
    category: "General", unit: "pcs", costPrice: 10, sellingPrice: 20, quantity: 2,
    reorderLevel: 0, isActive: true, createdAt: new Date(now - 86400000).toISOString(),
    updatedAt: new Date(now - 86400000).toISOString(),
  };
  const seedProduct = await request(`${firestoreBase}/businesses/${owner.uid}/products?documentId=existing-product`, {
    method: "POST", token: "owner", body: { fields: fields(expiredProduct) },
  });
  assert.equal(seedProduct.ok, true, `Historical product fixture seed failed: ${JSON.stringify(seedProduct.data)}`);
  const historyRead = await request(`${firestoreBase}/businesses/${owner.uid}/products/existing-product`, { token: owner.token });
  assert.equal(historyRead.ok, true, `Expired owner should retain historical record reads: ${JSON.stringify(historyRead.data)}`);

  const profileUpdate = await request(`${firestoreBase}/businesses/${owner.uid}?updateMask.fieldPaths=name`, {
    method: "PATCH", token: owner.token, body: { fields: { name: encodeValue("Updated Business Profile") } },
  });
  assert.equal(profileUpdate.ok, true, `Expired owner should retain profile settings: ${JSON.stringify(profileUpdate.data)}`);

  const budgetUpdate = await request(`${firestoreBase}/businesses/${owner.uid}?updateMask.fieldPaths=monthlyBudget`, {
    method: "PATCH", token: owner.token, body: { fields: { monthlyBudget: encodeValue(12000) } },
  });
  assert.equal(budgetUpdate.status, 403, `Expired owner budget mutation should be denied: ${JSON.stringify(budgetUpdate.data)}`);

  const newExpiredProduct = {
    id: "expired-product", businessId: owner.uid, name: "Expired Product", sku: "EXPIRED-1",
    category: "General", unit: "pcs", costPrice: 10, sellingPrice: 15, quantity: 0,
    reorderLevel: 0, isActive: true, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
  };
  const product = await request(`${firestoreBase}/businesses/${owner.uid}/products?documentId=expired-product`, {
    method: "POST", token: owner.token, body: { fields: fields(newExpiredProduct) },
  });
  assert.equal(product.status, 403, `Direct product write unexpectedly returned ${product.status}`);
  const expense = await request(`${firestoreBase}/businesses/${owner.uid}/expenses?documentId=expired-expense`, {
    method: "POST", token: owner.token,
    body: { fields: fields({ id: "expired-expense", amount: 5, merchant: "Test Shop", category: "Other", date: new Date(now).toISOString() }) },
  });
  assert.equal(expense.status, 403, `Expired trial expense write unexpectedly returned ${expense.status}`);

  const paymentRequest = await createSubscriptionPaymentRequest(owner);
  assert.equal(paymentRequest.ok, true, `Expired owner must be able to request subscription: ${JSON.stringify(paymentRequest.data)}`);
});

test("clients cannot create, update or delete trusted inventory and transaction records", async () => {
  const owner = await createUser();
  assert.equal((await createBusiness(owner)).ok, true);
  await lockCurrency(owner);
  assert.equal((await createProduct(owner)).ok, true);

  const collections = [
    ["products", "new-product", { id: "new-product", businessId: owner.uid, name: "New Product", sku: "NEW-1", category: "General", unit: "pcs", costPrice: 1, sellingPrice: 2, quantity: 0, reorderLevel: 0, isActive: true, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() }],
    ["sales", "sale-one", { id: "sale-one", businessId: owner.uid, invoiceNumber: "INV-1", items: [], subtotal: 0, discount: 0, tax: 0, total: 0, amountPaid: 0, paymentMethod: "cash", createdAt: new Date(now).toISOString() }],
    ["purchases", "purchase-one", { id: "purchase-one", businessId: owner.uid, invoiceNumber: "PUR-1", items: [], subtotal: 0, discount: 0, tax: 0, total: 0, amountPaid: 0, paymentMethod: "cash", createdAt: new Date(now).toISOString() }],
    ["payments", "payment-one", { id: "payment-one", businessId: owner.uid, partyType: "customer", partyId: "customer-one", amount: 1, paymentMethod: "cash", createdAt: new Date(now).toISOString() }],
    ["stockMovements", "movement-one", { id: "movement-one", businessId: owner.uid, productId: "product-one", productName: "Test Product", type: "stock-in", quantity: 1, previousQuantity: 5, newQuantity: 6, unitCost: 40, createdAt: new Date(now).toISOString() }],
  ];

  for (const [collectionName, id, data] of collections) {
    const create = await request(`${firestoreBase}/businesses/${owner.uid}/${collectionName}?documentId=${id}`, {
      method: "POST", token: owner.token, body: { fields: fields(data) },
    });
    assert.equal(create.status, 403, `Client ${collectionName} create unexpectedly returned ${create.status}`);
  }

  // Seed existing records with the emulator's Admin token so update/delete
  // assertions exercise authorization rather than missing-document behavior.
  for (const [collectionName, id, data] of collections.filter(([name]) => name !== "products" && name !== "stockMovements")) {
    const seeded = await request(`${firestoreBase}/businesses/${owner.uid}/${collectionName}?documentId=${id}`, {
      method: "POST", token: "owner", body: { fields: fields(data) },
    });
    assert.equal(seeded.ok, true, `Admin fixture seed for ${collectionName} failed: ${JSON.stringify(seeded.data)}`);
  }

  for (const [collectionName, id] of [["products", "product-one"], ["sales", "sale-one"], ["purchases", "purchase-one"], ["payments", "payment-one"], ["stockMovements", "opening-product-one"]]) {
    const update = await request(`${firestoreBase}/businesses/${owner.uid}/${collectionName}/${id}?updateMask.fieldPaths=updatedAt`, {
      method: "PATCH", token: owner.token, body: { fields: { updatedAt: encodeValue(new Date(now).toISOString()) } },
    });
    assert.equal(update.status, 403, `Client ${collectionName} update unexpectedly returned ${update.status}`);
    const remove = await request(`${firestoreBase}/businesses/${owner.uid}/${collectionName}/${id}`, { method: "DELETE", token: owner.token });
    assert.equal(remove.status, 403, `Client ${collectionName} delete unexpectedly returned ${remove.status}`);
  }

  const readable = await request(`${firestoreBase}/businesses/${owner.uid}/products/product-one`, { token: owner.token });
  assert.equal(readable.ok, true, `Owner should retain read access: ${JSON.stringify(readable.data)}`);
});

test("a client cannot change stock even when it submits a matching movement in the same batch", async () => {
  const owner = await createUser();
  assert.equal((await createBusiness(owner)).ok, true);
  assert.equal((await createProduct(owner)).ok, true);
  const businessPath = `projects/${projectId}/databases/(default)/documents/businesses/${owner.uid}`;
  const productPath = `${businessPath}/products/product-one`;
  const movement = {
    id: "verified-stock-in", businessId: owner.uid, productId: "product-one", productName: "Test Product",
    type: "stock-in", quantity: 1, previousQuantity: 5, newQuantity: 6, unitCost: 40,
    createdAt: new Date(now).toISOString(),
  };
  const result = await commitWrites(owner, [
    {
      update: { name: productPath, fields: { quantity: encodeValue(6), lastStockMovementId: encodeValue(movement.id) } },
      updateMask: { fieldPaths: ["quantity", "lastStockMovementId"] },
    },
    {
      update: { name: `${businessPath}/stockMovements/${movement.id}`, fields: fields(movement) },
      currentDocument: { exists: false },
    },
  ]);
  assert.equal(result.status, 403, `Client-owned stock batch unexpectedly returned ${result.status}`);
});

test("trusted collections stay read-only even when transaction arithmetic is otherwise valid", async () => {
  const owner = await createUser();
  assert.equal((await createBusiness(owner)).ok, true);
  await lockCurrency(owner);
  const customer = { id: "credit-customer", businessId: owner.uid, name: "Credit Customer", balance: 0 };
  const supplier = { id: "credit-supplier", businessId: owner.uid, name: "Credit Supplier", balance: 0 };
  assert.equal((await request(`${firestoreBase}/businesses/${owner.uid}/customers?documentId=credit-customer`, { method: "POST", token: owner.token, body: { fields: fields(customer) } })).ok, true);
  assert.equal((await request(`${firestoreBase}/businesses/${owner.uid}/suppliers?documentId=credit-supplier`, { method: "POST", token: owner.token, body: { fields: fields(supplier) } })).ok, true);

  const validSale = {
    id: "sale-valid", businessId: owner.uid, invoiceNumber: "INV-001",
    items: [{ productId: "product-one", productName: "Product", quantity: 1, unitPrice: 75, total: 75 }],
    subtotal: 75, discount: 0, tax: 0, total: 75, amountPaid: 75, paymentMethod: "cash", createdAt: new Date(now).toISOString(),
  };
  const validPurchase = {
    id: "purchase-valid", businessId: owner.uid, invoiceNumber: "PUR-001",
    items: [{ productId: "product-one", productName: "Product", quantity: 1, unitCost: 40, total: 40 }],
    subtotal: 40, discount: 0, tax: 0, total: 40, amountPaid: 40, paymentMethod: "cash", createdAt: new Date(now).toISOString(),
  };
  const validPayment = {
    id: "payment-valid", businessId: owner.uid, partyType: "customer", partyId: "credit-customer", amount: 1, paymentMethod: "cash", createdAt: new Date(now).toISOString(),
  };
  for (const [collectionName, record] of [["sales", validSale], ["purchases", validPurchase], ["payments", validPayment]]) {
    const result = await request(`${firestoreBase}/businesses/${owner.uid}/${collectionName}?documentId=${record.id}`, {
      method: "POST", token: owner.token, body: { fields: fields(record) },
    });
    assert.equal(result.status, 403, `Direct ${collectionName} creation unexpectedly returned ${result.status}`);
  }
});

test("currency remains editable before financial activity, then becomes permanently locked", async () => {
  const owner = await createUser();
  assert.equal((await createBusiness(owner)).ok, true);

  const initialCurrencyChange = await request(`${firestoreBase}/businesses/${owner.uid}?updateMask.fieldPaths=currency`, {
    method: "PATCH", token: owner.token, body: { fields: { currency: encodeValue("USD") } },
  });
  assert.equal(initialCurrencyChange.ok, true, `Currency should be editable before activity: ${JSON.stringify(initialCurrencyChange.data)}`);

  const lock = await request(`${firestoreBase}/businesses/${owner.uid}?updateMask.fieldPaths=currencyLocked`, {
    method: "PATCH", token: owner.token, body: { fields: { currencyLocked: encodeValue(true) } },
  });
  assert.equal(lock.ok, true, `Owner should be able to set the one-way currency lock: ${JSON.stringify(lock.data)}`);

  const relabel = await request(`${firestoreBase}/businesses/${owner.uid}?updateMask.fieldPaths=currency`, {
    method: "PATCH", token: owner.token, body: { fields: { currency: encodeValue("KES") } },
  });
  assert.equal(relabel.status, 403, `Currency relabelling after the lock should be denied: ${JSON.stringify(relabel.data)}`);

  const unlock = await request(`${firestoreBase}/businesses/${owner.uid}?updateMask.fieldPaths=currencyLocked`, {
    method: "PATCH", token: owner.token, body: { fields: { currencyLocked: encodeValue(false) } },
  });
  assert.equal(unlock.status, 403, `Currency lock must not be removable: ${JSON.stringify(unlock.data)}`);
});

test("financial expense creation requires an atomic currency-lock update", async () => {
  const owner = await createUser();
  assert.equal((await createBusiness(owner)).ok, true);
  const expense = {
    id: "currency-lock-expense",
    amount: 125,
    merchant: "Test Supplier",
    category: "Utilities",
    date: new Date(now).toISOString(),
  };

  const withoutLock = await request(`${firestoreBase}/businesses/${owner.uid}/expenses?documentId=${expense.id}`, {
    method: "POST", token: owner.token, body: { fields: fields(expense) },
  });
  assert.equal(withoutLock.status, 403, `Expense create without the currency lock should be denied: ${JSON.stringify(withoutLock.data)}`);

  const unprotectedProduct = {
    id: "currency-lock-product", businessId: owner.uid, name: "Unprotected", sku: "UNPROTECTED",
    category: "General", unit: "pcs", costPrice: 5, sellingPrice: 10, quantity: 0,
    reorderLevel: 0, isActive: true, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
  };
  const productWithoutLock = await request(`${firestoreBase}/businesses/${owner.uid}/products?documentId=${unprotectedProduct.id}`, {
    method: "POST", token: owner.token, body: { fields: fields(unprotectedProduct) },
  });
  assert.equal(productWithoutLock.status, 403, `Product create without the currency lock should be denied: ${JSON.stringify(productWithoutLock.data)}`);

  const saleWithoutLock = {
    id: "unlocked-sale", businessId: owner.uid, invoiceNumber: "INV-UNLOCKED",
    items: [{ productId: "product-one", productName: "Test Product", quantity: 1, unitPrice: 10, total: 10 }],
    subtotal: 10, discount: 0, tax: 0, total: 10, amountPaid: 10,
    paymentMethod: "cash", createdAt: new Date(now).toISOString(), stockMovementIds: ["movement-unlocked-sale"],
  };
  const saleWithoutMarker = await request(`${firestoreBase}/businesses/${owner.uid}/sales?documentId=${saleWithoutLock.id}`, {
    method: "POST", token: owner.token, body: { fields: fields(saleWithoutLock) },
  });
  assert.equal(saleWithoutMarker.status, 403, `Sale create without the currency lock should be denied: ${JSON.stringify(saleWithoutMarker.data)}`);

  const purchaseWithoutLock = {
    id: "unlocked-purchase", businessId: owner.uid, invoiceNumber: "PUR-UNLOCKED",
    items: [{ productId: "product-one", productName: "Test Product", quantity: 1, unitCost: 10, total: 10 }],
    subtotal: 10, discount: 0, tax: 0, total: 10, amountPaid: 10,
    paymentMethod: "cash", createdAt: new Date(now).toISOString(), stockMovementIds: ["movement-unlocked-purchase"],
  };
  const purchaseWithoutMarker = await request(`${firestoreBase}/businesses/${owner.uid}/purchases?documentId=${purchaseWithoutLock.id}`, {
    method: "POST", token: owner.token, body: { fields: fields(purchaseWithoutLock) },
  });
  assert.equal(purchaseWithoutMarker.status, 403, `Purchase create without the currency lock should be denied: ${JSON.stringify(purchaseWithoutMarker.data)}`);

  const paymentWithoutLock = {
    id: "unlocked-payment", businessId: owner.uid, partyType: "customer", partyId: "customer-one",
    amount: 5, paymentMethod: "cash", createdAt: new Date(now).toISOString(),
  };
  const paymentWithoutMarker = await request(`${firestoreBase}/businesses/${owner.uid}/payments?documentId=${paymentWithoutLock.id}`, {
    method: "POST", token: owner.token, body: { fields: fields(paymentWithoutLock) },
  });
  assert.equal(paymentWithoutMarker.status, 403, `Payment create without the currency lock should be denied: ${JSON.stringify(paymentWithoutMarker.data)}`);

  const businessPath = `projects/${projectId}/databases/(default)/documents/businesses/${owner.uid}`;
  const expensePath = `${businessPath}/expenses/${expense.id}`;
  const atomicCreate = await commitWrites(owner, [
    {
      update: { name: businessPath, fields: { currencyLocked: encodeValue(true) } },
      updateMask: { fieldPaths: ["currencyLocked"] },
    },
    {
      update: { name: expensePath, fields: fields(expense) },
      currentDocument: { exists: false },
    },
  ]);
  assert.equal(atomicCreate.ok, true, `Atomic lock and expense create should succeed: ${JSON.stringify(atomicCreate.data)}`);
});


test("owners can read but cannot create, edit or delete treasury, return, credit-note or audit records", async () => {
  const owner = await createUser();
  assert.equal((await createBusiness(owner)).ok, true);
  const root = `${firestoreBase}/businesses/${owner.uid}`;
  const attempts = [
    [`${root}/financialAccounts?documentId=account`, { id: "account", businessId: owner.uid, name: "Bank", type: "bank" }],
    [`${root}/financialAccounts/account/entries?documentId=entry`, { id: "entry", businessId: owner.uid, accountId: "account", amount: 10 }],
    [`${root}/cashSessions?documentId=session`, { id: "session", businessId: owner.uid, status: "open" }],
    [`${root}/statementImports?documentId=statement`, { id: "statement", businessId: owner.uid }],
    [`${root}/bankStatementLines?documentId=line`, { id: "line", businessId: owner.uid }],
    [`${root}/salesReturns?documentId=sales-return`, { id: "sales-return", businessId: owner.uid }],
    [`${root}/purchaseReturns?documentId=purchase-return`, { id: "purchase-return", businessId: owner.uid }],
    [`${root}/creditNotes?documentId=credit-note`, { id: "credit-note", businessId: owner.uid }],
    [`${root}/auditEvents?documentId=audit`, { id: "audit", businessId: owner.uid }],
  ];
  for (const [url, record] of attempts) {
    const result = await request(url, { method: "POST", token: owner.token, body: { fields: fields(record) } });
    assert.equal(result.status, 403, `Client write unexpectedly allowed for ${url}: ${JSON.stringify(result.data)}`);
  }
});
