"use client";

import { usePathname } from "next/navigation";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  collection,
  deleteField,
  Timestamp,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  runTransaction,
  setDoc,
  writeBatch,
  query,
  where,
  limit,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { callTrustedTransaction } from "@/lib/trusted-transactions";
import { allocateAccountPayment } from "@/lib/accounting";
import { businessWritesAllowed } from "@/lib/subscription-policy.mjs";
import {
  calculateTotals,
  calculateOutstandingBalance,
  assertUniqueProductIds,
  calculateStockDelta,
  validatePaymentAmount,
  validatePaymentMethod,
  roundMoney,
} from "@/lib/financial-integrity.mjs";
import {
  allocatePurchaseDiscount,
  calculateWeightedAverageCost,
  roundQuantity,
  roundQuantityDelta,
  roundUnitCost,
  roundUnitPrice,
  validateUnitQuantity,
} from "@/lib/inventory-costing.mjs";
import { useAuth } from "@/context/auth-context";
import {
  Business,
  Customer,
  Product,
  Purchase,
  Sale,
  StockMovement,
  AccountPayment,
  CreditNote,
  SalesReturn,
  PurchaseReturn,
  Supplier,
  Currency,
  CURRENCY_SYMBOLS,
  DEFAULT_CATEGORIES,
} from "@/types";
import { useToast } from "@/hooks/use-toast";

const uid = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const LOCAL_KEY = (businessId: string) => `inventory-tracker:${businessId || "guest"}:v1`;

function readAccountRevision(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

// Firebase rejects `undefined` fields unless the Firestore instance opts into
// ignoreUndefinedProperties. UI forms intentionally use undefined for blank
// optional fields (barcode, phone, email, reference), so strip those fields
// before sending plain records to Firestore while preserving Timestamp/Date.
function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripUndefined(item)) as T;
  if (value !== null && typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, item]) => item !== undefined)
          .map(([key, item]) => [key, stripUndefined(item)]),
      ) as T;
    }
  }
  return value;
}

type State = {
  business: Business;
  products: Product[];
  suppliers: Supplier[];
  customers: Customer[];
  movements: StockMovement[];
  sales: Sale[];
  purchases: Purchase[];
  payments: AccountPayment[];
  creditNotes: CreditNote[];
  salesReturns: SalesReturn[];
  purchaseReturns: PurchaseReturn[];
};

function emptyState(): State {
  const createdAt = now();
  return {
    business: {
      id: "",
      name: "My Business",
      currency: "KES",
      ownerId: "",
      createdAt,
    },
    products: [],
    suppliers: [],
    customers: [],
    movements: [],
    sales: [],
    purchases: [],
    payments: [],
    creditNotes: [],
    salesReturns: [],
    purchaseReturns: [],
  };
}

interface InventoryContextValue extends State {
  loading: boolean;
  categories: string[];
  currencySymbol: string;
  addProduct: (
    p: Omit<Product, "id" | "businessId" | "createdAt" | "updatedAt"> & { id?: string },
  ) => Promise<Product>;
  updateProduct: (p: Product) => Promise<void>;
  deleteProduct: (id: string) => Promise<void>;
  adjustStock: (
    productId: string,
    quantity: number,
    type: StockMovement["type"],
    note?: string,
    reference?: string,
    adjustmentDirection?: "increase" | "decrease",
    requestId?: string,
  ) => Promise<void>;
  recordSale: (sale: {
    id?: string; invoiceNumber: string; customerId?: string;
    items: Array<{ productId: string; productName: string; quantity: number; unitPrice: number }>;
    subtotal: number; discount: number; taxRate: number;
    paymentMethod: Sale["paymentMethod"]; amountPaid: number;
  }) => Promise<Sale>;
  recordPurchase: (purchase: {
    id?: string; invoiceNumber: string; supplierId?: string;
    items: Array<{ productId: string; productName: string; quantity: number; unitCost: number }>;
    subtotal: number; discount: number; taxRate: number;
    paymentMethod: Purchase["paymentMethod"]; amountPaid: number;
  }) => Promise<Purchase>;
  addSupplier: (
    s: Omit<Supplier, "id" | "businessId" | "createdAt">,
  ) => Promise<void>;
  addCustomer: (
    c: Omit<Customer, "id" | "businessId" | "createdAt">,
  ) => Promise<void>;
  payments: AccountPayment[];
  recordAccountPayment: (
    payment: Omit<AccountPayment, "id" | "businessId" | "createdAt" | "allocations" | "allocationMethod"> & { id?: string },
  ) => Promise<AccountPayment>;
  setCurrency: (currency: Currency) => Promise<void>;
  updateBusiness: (
    patch: Partial<
      Pick<
        Business,
        "name" | "phone" | "email" | "address" | "taxNumber" | "logoUrl"
      >
    >,
  ) => Promise<void>;
}

const InventoryContext = createContext<InventoryContextValue | null>(null);

export function InventoryProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const pathname = usePathname();
  const { toast } = useToast();
  const [state, setState] = useState<State>(emptyState());
  const [loading, setLoading] = useState(true);
  const businessId = user?.uid ?? "";
  const firebaseMode = Boolean(db && user);

  // Never let one account's previous in-memory records flash in another workspace.
  useEffect(() => {
    setState(emptyState());
  }, [businessId]);

  // No local/demo data mode: authenticated Firestore is the source of truth.
  useEffect(() => {
    if (!user || firebaseMode) {
      if (!user) setLoading(false);
      return;
    }
  }, [user, firebaseMode]);

  // Restore local workspace data when cloud mode is unavailable. Previously the
  // app wrote local data but never hydrated it, so a refresh looked like data loss.
  useEffect(() => {
    if (firebaseMode || typeof window === "undefined") return;
    try {
      const raw = localStorage.getItem(LOCAL_KEY(businessId));
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<State>;
        setState((current) => ({
          ...current,
          ...parsed,
          business: { ...current.business, ...(parsed.business ?? {}) },
          products: Array.isArray(parsed.products) ? parsed.products : [],
          suppliers: Array.isArray(parsed.suppliers) ? parsed.suppliers : [],
          customers: Array.isArray(parsed.customers) ? parsed.customers : [],
          movements: Array.isArray(parsed.movements) ? parsed.movements : [],
          sales: Array.isArray(parsed.sales) ? parsed.sales : [],
          purchases: Array.isArray(parsed.purchases) ? parsed.purchases : [],
          payments: Array.isArray(parsed.payments) ? parsed.payments : [],
        }));
      } else {
        setState(emptyState());
      }
    } catch (error) {
      console.error("Local inventory restore failed", error);
      setState(emptyState());
      toast({ variant: "destructive", title: "Local data could not be restored", description: "Stored workspace data could not be read in this browser." });
    }
    setLoading(false);
  }, [firebaseMode, businessId, toast]);

  // Firebase becomes the source of truth for authenticated users.
  useEffect(() => {
    const firestore = db;
    if (pathname?.startsWith("/platform-admin")) {
      setLoading(false);
      return;
    }
    if (!firebaseMode || !firestore || !user) return;
    let cancelled = false;
    setLoading(true);

    const businessRef = doc(firestore, "businesses", businessId);
    let initializationStage = "provisioning business workspace";
    const seedBusiness = async () => {
      // The signed-in UID is the business ID. Provisioning is a narrowly
      // authorized Firestore create, so ordinary workspace setup works on Spark.
      // The transaction prevents two simultaneous first logins from overwriting
      // an existing profile or resetting its trial.
      await runTransaction(firestore, async (tx) => {
        const existing = await tx.get(businessRef);
        if (existing.exists()) {
          const data = existing.data() as Partial<Business>;
          if (data.id !== user.uid || data.ownerId !== user.uid) {
            throw new Error("The existing business record does not belong to this account. No data was changed.");
          }
          return;
        }
        initializationStage = "creating new business record";
        const trialStartedAt = Timestamp.now();
        const trialEndsAt = Timestamp.fromMillis(trialStartedAt.toMillis() + 21 * 24 * 60 * 60 * 1000);
        tx.set(businessRef, {
          id: user.uid,
          name: user.displayName ? `${user.displayName.trim().slice(0, 80)}'s Business` : "My Business",
          currency: "KES",
          ownerId: user.uid,
          createdAt: now(),
          subscription: {
            planId: "trial",
            status: "trialing",
            trialStartedAt,
            trialEndsAt,
            updatedAt: trialStartedAt,
          },
        });
      });
    };

    const unsubscribers: (() => void)[] = [];
    (async () => {
      try {
        await seedBusiness();
        if (cancelled) return;

        // One-time, owner-scoped migration for workspaces created before the
        // currency lock existed. Firestore rules cannot query a collection for
        // arbitrary existing records, so persist the lock before enabling UI
        // writes for a legacy workspace that already has currency-bearing data.
        const currentBusiness = await getDoc(businessRef);
        if (currentBusiness.exists() && currentBusiness.data().currencyLocked !== true) {
          const financialCollections = ["products", "sales", "purchases", "payments", "expenses"];
          const activitySnapshots = await Promise.all(financialCollections.map((name) =>
            getDocs(query(collection(firestore, "businesses", businessId, name), limit(1))),
          ));
          const hasSavedBudget = Number(currentBusiness.data().monthlyBudget ?? 0) > 0;
          if (hasSavedBudget || activitySnapshots.some((snapshot) => !snapshot.empty)) {
            await runTransaction(firestore, async (transaction) => {
              const businessSnapshot = await transaction.get(businessRef);
              if (!businessSnapshot.exists()) throw new Error("Business workspace could not be found during currency-lock migration.");
              if (businessSnapshot.data().currencyLocked !== true) {
                transaction.update(businessRef, { currencyLocked: true });
              }
            });
          }
        }
        if (cancelled) return;

        unsubscribers.push(
          onSnapshot(
            businessRef,
            (snap) => {
              if (!snap.exists() || cancelled) return;
              const data = snap.data() as Business;
              setState((s) => ({
                ...s,
                business: {
                  ...s.business,
                  ...data,
                  id: businessId,
                  ownerId: user.uid,
                },
              }));
              setLoading(false);
            },
            (err) => {
              console.error("Failed to sync business snapshot", { code: err.code, message: err.message });
              setLoading(false);
              toast({ variant: "destructive", title: "Business sync failed", description: err.code === "permission-denied" ? "Firestore denied access to this business record. Verify that the business document ID matches your signed-in account and that the latest rules are deployed." : "The business record could not be synchronized. Check your connection and retry." });
            },
          ),
        );

        const read = <T,>(
          name: string,
          mapper: (data: Record<string, unknown>) => T,
        ) =>
          onSnapshot(
            collection(firestore, "businesses", businessId, name),
            (snap) => {
              if (cancelled) return;
              const values = snap.docs.map((d) =>
                mapper({ ...d.data(), id: d.id }),
              );
              // Firestore collection snapshots have no guaranteed document order.
              // Sort dated records client-side so newly written stock movements
              // appear first immediately, without requiring a composite index.
              const newestFirst = values.sort((a, b) => {
                const readTime = (record: T) => {
                  const value = (record as T & { createdAt?: unknown }).createdAt;
                  if (value instanceof Date) return value.getTime();
                  if (value && typeof value === "object" && "toDate" in value
                    && typeof (value as { toDate?: unknown }).toDate === "function") {
                    const date = (value as { toDate: () => Date }).toDate();
                    return date instanceof Date ? date.getTime() : 0;
                  }
                  const parsed = Date.parse(String(value ?? ""));
                  return Number.isFinite(parsed) ? parsed : 0;
                };
                return readTime(b) - readTime(a);
              });
              // The Firestore collection is named `stockMovements`, while the
              // context intentionally exposes it as `movements` to the UI.
              const stateKey = name === "stockMovements" ? "movements" : name;
              setState((s) => ({ ...s, [stateKey]: newestFirst }) as State);
              setLoading(false);
            },
            (err) => {
              console.error(`Failed to sync ${name} collection`, { code: err.code, message: err.message });
              setLoading(false);
              toast({ variant: "destructive", title: `${name} sync failed`, description: err.code === "permission-denied" ? `Firestore denied access to ${name}. Verify that the signed-in account owns this workspace and that the latest rules are deployed.` : `The ${name} collection could not be synchronized. Check your connection and retry.` });
            },
          );

        unsubscribers.push(
          read<Product>("products", (d) => d as unknown as Product),
        );
        unsubscribers.push(
          read<Supplier>("suppliers", (d) => d as unknown as Supplier),
        );
        unsubscribers.push(
          read<Customer>("customers", (d) => d as unknown as Customer),
        );
        unsubscribers.push(
          read<StockMovement>(
            "stockMovements",
            (d) => d as unknown as StockMovement,
          ),
        );
        unsubscribers.push(read<Sale>("sales", (d) => d as unknown as Sale));
        unsubscribers.push(
          read<Purchase>("purchases", (d) => d as unknown as Purchase),
        );
        unsubscribers.push(
          read<AccountPayment>(
            "payments",
            (d) => d as unknown as AccountPayment,
          ),
        );
        unsubscribers.push(read<CreditNote>("creditNotes", (d) => d as unknown as CreditNote));
        unsubscribers.push(read<SalesReturn>("salesReturns", (d) => d as unknown as SalesReturn));
        unsubscribers.push(read<PurchaseReturn>("purchaseReturns", (d) => d as unknown as PurchaseReturn));
      } catch (e) {
        const errorDetails =
          typeof e === "object" && e !== null
            ? (e as { code?: unknown; message?: unknown })
            : undefined;
        const code =
          typeof errorDetails?.code === "string" ? errorDetails.code : "unknown";
        const message =
          typeof errorDetails?.message === "string"
            ? errorDetails.message
            : e instanceof Error
              ? e.message
              : "Unknown error";
        console.error(`Firebase initialization failed during ${initializationStage}`, {
          code,
          message,
        });
        toast({
          variant: "destructive",
          title: `Cloud sync failed: ${initializationStage}`,
          description: code === "permission-denied"
            ? "Firestore denied this operation. Check workspace ownership and the deployed rules; no existing business profile was overwritten."
            : message === "Unknown error" ? "Please retry or contact support with the operation shown here." : message,
        });
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      unsubscribers.forEach((unsub) => unsub());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firebaseMode, businessId, user, pathname]);

  const persistLocal = useCallback(
    (next: State) => {
      if (!firebaseMode && typeof window !== "undefined")
        localStorage.setItem(LOCAL_KEY(businessId), JSON.stringify(next));
    },
    [firebaseMode, businessId],
  );

  const assertBusinessWriteAccess = useCallback(() => {
    if (!firebaseMode || businessWritesAllowed(state.business.subscription)) return;
    throw new Error("Your free trial has ended. Your existing records remain available, but business changes are paused until you subscribe to a plan.");
  }, [firebaseMode, state.business.subscription]);

  const addProduct = useCallback(
    async (input: Omit<Product, "id" | "businessId" | "createdAt" | "updatedAt"> & { id?: string }) => {
      assertBusinessWriteAccess();
      if (!input.name?.trim() || !input.sku?.trim()) throw new Error("Product name and SKU are required.");
      if (![input.costPrice, input.sellingPrice].every((n) => Number.isFinite(n) && n >= 0)) throw new Error("Prices must be valid non-negative numbers.");
      const openingQuantity = validateUnitQuantity(input.quantity, input.unit, "Opening stock", true);
      const reorderLevel = validateUnitQuantity(input.reorderLevel, input.unit, "Reorder level", true);
      const openingCost = roundUnitCost(input.costPrice);
      const normalizedSku = input.sku.trim();
      if (state.products.some((item) => item.sku.trim().toLowerCase() === normalizedSku.toLowerCase())) throw new Error("That SKU already exists. Use a unique SKU.");
      if (input.barcode?.trim() && state.products.some((item) => item.barcode?.trim() === input.barcode?.trim())) throw new Error("That barcode is already assigned to another product.");
      const productId = input.id || uid();
      const createdAt = now();
      const product: Product = {
        ...input,
        name: input.name.trim(),
        sku: normalizedSku,
        costPrice: openingCost,
        sellingPrice: roundUnitPrice(input.sellingPrice),
        quantity: openingQuantity,
        reorderLevel,
        id: productId,
        businessId,
        createdAt,
        updatedAt: createdAt,
      };
      const firestore = db;
      if (firebaseMode && firestore) {
        const saved = await callTrustedTransaction<Product & { lastStockMovementId?: string }>("createProduct", {
          ...stripUndefined(product),
          expectedCurrency: state.business.currency,
        });
        toast({ title: "Product added", description: `${saved.name} is now in your inventory.` });
        return saved;
      }
      const movement: StockMovement | null = openingQuantity > 0 ? {
        id: uid(), businessId, productId, productName: product.name,
        type: "opening", quantity: openingQuantity, previousQuantity: 0, newQuantity: openingQuantity,
        unitCost: openingCost, reference: "Opening stock", createdAt, createdBy: user?.uid,
      } : null;
      const localProduct = { ...product, ...(movement ? { lastStockMovementId: movement.id } : {}) };
      setState((current) => {
        const next = {
          ...current,
          business: { ...current.business, currencyLocked: true },
          products: [localProduct, ...current.products],
          movements: movement ? [movement, ...current.movements] : current.movements,
        };
        persistLocal(next);
        return next;
      });
      toast({ title: "Product added", description: `${product.name} is now in your inventory.` });
      return localProduct;
    },
    [assertBusinessWriteAccess, businessId, firebaseMode, persistLocal, state.business.currency, state.products, toast, user?.uid],
  );

  const updateProduct = useCallback(
    async (product: Product) => {
      assertBusinessWriteAccess();
      if (!product.id || !product.name?.trim() || !product.sku?.trim()) throw new Error("Product name and SKU are required.");
      if (![product.costPrice, product.sellingPrice].every((n) => Number.isFinite(n) && n >= 0)) throw new Error("Prices must be valid non-negative numbers.");
      const validatedQuantity = validateUnitQuantity(product.quantity, product.unit, "Stock quantity", true);
      const validatedReorderLevel = validateUnitQuantity(product.reorderLevel, product.unit, "Reorder level", true);
      const validatedCostPrice = roundUnitCost(product.costPrice);
      const validatedSellingPrice = roundUnitPrice(product.sellingPrice);
      if (state.products.some((item) => item.id !== product.id && item.sku.trim().toLowerCase() === product.sku.trim().toLowerCase())) throw new Error("That SKU already exists. Use a unique SKU.");
      if (product.barcode?.trim() && state.products.some((item) => item.id !== product.id && item.barcode?.trim() === product.barcode?.trim())) throw new Error("That barcode is already assigned to another product.");
      const previous = state.products.find((item) => item.id === product.id);
      if (!previous) throw new Error("Product not found. Refresh the inventory and try again.");
      const hasStockHistory = Boolean(previous.lastStockMovementId) || previous.quantity > 0 || state.movements.some((item) => item.productId === product.id);
      if (hasStockHistory && previous.unit !== product.unit) throw new Error("A product unit cannot change after stock movements exist. Create a new product with the correct unit instead.");
      if (hasStockHistory && roundUnitCost(previous.costPrice) !== validatedCostPrice) throw new Error("Average cost is maintained automatically from purchase receipts. Record a purchase to update inventory cost.");
      if (roundQuantityDelta(validatedQuantity - previous.quantity) !== 0) throw new Error("Use Stock Movements to change on-hand stock so a reason is recorded in the audit trail.");
      const updated = {
        ...product,
        costPrice: validatedCostPrice,
        sellingPrice: validatedSellingPrice,
        quantity: validatedQuantity,
        reorderLevel: validatedReorderLevel,
        name: product.name.trim(),
        sku: product.sku.trim(),
        updatedAt: now(),
      };
      const firestore = db;
      if (firebaseMode && firestore) {
        await callTrustedTransaction<Product>("updateProduct", {
          ...stripUndefined(updated),
          expectedQuantity: previous.quantity,
          expectedCurrency: state.business.currency,
        });
      } else {
        const delta = roundQuantityDelta(updated.quantity - previous.quantity);
        const movement: StockMovement | null = delta !== 0 ? {
          id: uid(), businessId, productId: product.id, productName: updated.name,
          type: previous.quantity === 0 && !previous.lastStockMovementId ? "opening" : "adjustment",
          quantity: delta, previousQuantity: previous.quantity, newQuantity: updated.quantity,
          unitCost: updated.costPrice,
          reference: previous.quantity === 0 && !previous.lastStockMovementId ? "Opening stock" : "Product edit stock adjustment",
          note: previous.quantity === 0 && !previous.lastStockMovementId ? undefined : "Quantity changed from product editor",
          createdAt: now(), createdBy: user?.uid,
        } : null;
        setState((current) => {
          const next = {
            ...current,
            business: { ...current.business, currencyLocked: true },
            products: current.products.map((item) => item.id === product.id ? { ...updated, ...(movement ? { lastStockMovementId: movement.id } : {}) } : item),
            movements: movement ? [movement, ...current.movements] : current.movements,
          };
          persistLocal(next);
          return next;
        });
      }
      toast({ title: "Product updated", description: product.name });
    },
    [assertBusinessWriteAccess, businessId, firebaseMode, persistLocal, state.business.currency, state.movements, state.products, toast, user?.uid],
  );

  const deleteProduct = useCallback(
    async (id: string) => {
      assertBusinessWriteAccess();
      const product = state.products.find((item) => item.id === id);
      if (!product) throw new Error("Product not found. Refresh the inventory and try again.");
      // Keep product history referentially intact. Archive rather than delete;
      // stock movements, sales and purchases remain readable for reports.
      await updateProduct({ ...product, isActive: false });
      toast({ title: "Product archived", description: `${product.name} remains available in historical records.` });
    },
    [assertBusinessWriteAccess, state.products, toast, updateProduct],
  );

  const adjustStock = useCallback(
    async (productId: string, quantity: number, type: StockMovement["type"], note?: string, reference?: string, adjustmentDirection: "increase" | "decrease" = "decrease", requestId?: string) => {
      assertBusinessWriteAccess();
      const product = state.products.find((item) => item.id === productId);
      if (!product) throw new Error("Product not found");
      const amount = validateUnitQuantity(Math.abs(quantity), product.unit, "Movement quantity");
      if ((type === "adjustment" || type === "damage") && !note?.trim()) throw new Error("Add a reason for this stock adjustment or damage entry.");
      const delta = roundQuantityDelta(calculateStockDelta(type, amount, adjustmentDirection));
      const movementId = requestId || uid();
      const firestore = db;
      if (firebaseMode && firestore) {
        await callTrustedTransaction<StockMovement>("adjustStock", {
          id: movementId,
          productId,
          quantity: amount,
          type,
          direction: adjustmentDirection,
          ...(note ? { note } : {}),
          ...(reference ? { reference } : {}),
          expectedCurrency: state.business.currency,
        });
      } else {
        const nextQuantity = roundQuantity(product.quantity + delta);
        if (nextQuantity < 0) throw new Error("Not enough stock available");
        const movement: StockMovement = {
          id: movementId, businessId, productId, productName: product.name, type,
          quantity: delta, previousQuantity: product.quantity, newQuantity: nextQuantity,
          unitCost: roundUnitCost(product.costPrice), note, reference, createdAt: now(), createdBy: user?.uid,
        };
        setState((current) => {
          const next = {
            ...current,
            products: current.products.map((item) => item.id === productId ? { ...item, quantity: nextQuantity, updatedAt: now(), lastStockMovementId: movement.id } : item),
            movements: [movement, ...current.movements],
          };
          persistLocal(next);
          return next;
        });
      }
      toast({ title: "Stock updated", description: `${product.name}: ${delta > 0 ? "+" : ""}${delta} ${product.unit}` });
    },
    [assertBusinessWriteAccess, businessId, firebaseMode, persistLocal, state.business.currency, state.products, toast, user?.uid],
  );

  const addSupplier = useCallback(
    async (input: Omit<Supplier, "id" | "businessId" | "createdAt">) => {
      assertBusinessWriteAccess();
      const supplier: Supplier = {
        id: uid(), businessId, name: input.name.trim(), balance: Number(input.balance ?? 0), createdAt: now(),
        ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
        ...(input.email?.trim() ? { email: input.email.trim() } : {}),
        ...(input.address?.trim() ? { address: input.address.trim() } : {}),
      };
      if (!supplier.name || !Number.isFinite(supplier.balance) || supplier.balance < 0) throw new Error("Enter a supplier name and valid balance.");
      if (firebaseMode && db) await setDoc(doc(db, "businesses", businessId, "suppliers", supplier.id), stripUndefined(supplier));
      else setState((current) => { const next = { ...current, suppliers: [supplier, ...current.suppliers] }; persistLocal(next); return next; });
    },
    [assertBusinessWriteAccess, businessId, firebaseMode, persistLocal],
  );

  const addCustomer = useCallback(
    async (input: Omit<Customer, "id" | "businessId" | "createdAt">) => {
      assertBusinessWriteAccess();
      const customer: Customer = {
        id: uid(), businessId, name: input.name.trim(), balance: Number(input.balance ?? 0), createdAt: now(),
        ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
        ...(input.email?.trim() ? { email: input.email.trim() } : {}),
      };
      if (!customer.name || !Number.isFinite(customer.balance) || customer.balance < 0) throw new Error("Enter a customer name and valid balance.");
      if (firebaseMode && db) await setDoc(doc(db, "businesses", businessId, "customers", customer.id), stripUndefined(customer));
      else setState((current) => { const next = { ...current, customers: [customer, ...current.customers] }; persistLocal(next); return next; });
    },
    [assertBusinessWriteAccess, businessId, firebaseMode, persistLocal],
  );

  const recordSale = useCallback(async (input: {
    id?: string; invoiceNumber: string; customerId?: string;
    items: Array<{ productId: string; productName: string; quantity: number; unitPrice: number }>;
    subtotal: number; discount: number; taxRate: number;
    paymentMethod: Sale["paymentMethod"]; amountPaid: number;
  }): Promise<Sale> => {
    assertBusinessWriteAccess();
    if (!user || !businessId) throw new Error("Sign in before recording a sale.");
    if (!input.invoiceNumber.trim()) throw new Error("Invoice number is required.");
    const paymentMethod = validatePaymentMethod(input.paymentMethod) as Sale["paymentMethod"];
    assertUniqueProductIds(input.items, "sale");
    const saleId = input.id || uid();
    const firestore = db;

    if (firebaseMode && firestore) {
      const saved = await callTrustedTransaction<Sale>("recordSale", {
        id: saleId,
        invoiceNumber: input.invoiceNumber.trim(),
        ...(input.customerId ? { customerId: input.customerId } : {}),
        items: input.items.map(({ productId, quantity }) => ({ productId, quantity })),
        discount: input.discount,
        taxRate: input.taxRate,
        paymentMethod,
        amountPaid: input.amountPaid,
        expectedCurrency: state.business.currency,
      });
      toast({ title: "Sale recorded", description: `${saved.invoiceNumber} • ${CURRENCY_SYMBOLS[state.business.currency]}${saved.total.toFixed(2)}` });
      return saved;
    }

    const productsById = new Map(state.products.map((product) => [product.id, product]));
    const normalized = input.items.map((item) => {
      const product = productsById.get(item.productId);
      if (!product) throw new Error(`Product not found: ${item.productName}`);
      if (!product.isActive) throw new Error(`${product.name} is archived.`);
      const quantity = validateUnitQuantity(item.quantity, product.unit, `Sale quantity for ${product.name}`);
      if (product.quantity < quantity) throw new Error(`Insufficient stock for ${product.name}.`);
      return { ...item, quantity, unitPrice: product.sellingPrice, unitCost: product.costPrice, unit: product.unit, stockBefore: product.quantity };
    });
    const totals = calculateTotals({ items: normalized, priceField: "unitPrice", discount: input.discount, taxRate: input.taxRate, amountPaid: input.amountPaid });
    if (paymentMethod !== "credit" && totals.amountPaid !== totals.total) throw new Error("A non-credit sale must be paid in full.");
    if (paymentMethod === "credit" && !input.customerId) throw new Error("Select a customer for a credit sale.");
    if (input.customerId && !state.customers.some((customer) => customer.id === input.customerId)) throw new Error("The selected customer no longer exists.");
    const createdAt = now();
    const movements: StockMovement[] = totals.items.map((item, index) => ({
      id: uid(), businessId, productId: item.productId, productName: normalized[index].productName,
      type: "sale", quantity: -item.quantity, previousQuantity: normalized[index].stockBefore,
      newQuantity: roundQuantity(normalized[index].stockBefore - item.quantity),
      unitCost: roundUnitCost(normalized[index].unitCost), reference: input.invoiceNumber.trim(),
      referenceType: "sale", referenceId: saleId, createdAt, createdBy: user.uid,
    }));
    const sale: Sale = {
      id: saleId, businessId, invoiceNumber: input.invoiceNumber.trim(),
      ...(input.customerId ? { customerId: input.customerId } : {}),
      items: totals.items.map((item, index) => ({ ...item, productName: normalized[index].productName, unitCost: roundUnitCost(normalized[index].unitCost) })),
      subtotal: totals.subtotal, discount: totals.discount, tax: totals.tax, total: totals.total,
      paymentMethod, amountPaid: totals.amountPaid, stockMovementIds: movements.map((movement) => movement.id), createdAt,
    };
    setState((current) => {
      const next = {
        ...current,
        business: { ...current.business, currencyLocked: true },
        sales: [sale, ...current.sales],
        products: current.products.map((product) => {
          const itemIndex = totals.items.findIndex((line) => line.productId === product.id);
          return itemIndex < 0 ? product : {
            ...product,
            quantity: movements[itemIndex].newQuantity ?? product.quantity,
            lastStockMovementId: movements[itemIndex].id,
          };
        }),
        movements: [...movements, ...current.movements],
      };
      persistLocal(next);
      return next;
    });
    return sale;
  }, [assertBusinessWriteAccess, businessId, firebaseMode, persistLocal, state.business.currency, state.customers, state.products, toast, user]);

  const recordPurchase = useCallback(async (input: {
    id?: string; invoiceNumber: string; supplierId?: string;
    items: Array<{ productId: string; productName: string; quantity: number; unitCost: number }>;
    subtotal: number; discount: number; taxRate: number;
    paymentMethod: Purchase["paymentMethod"]; amountPaid: number;
  }): Promise<Purchase> => {
    assertBusinessWriteAccess();
    if (!user || !businessId) throw new Error("Sign in before recording a purchase.");
    if (!input.invoiceNumber.trim()) throw new Error("Supplier invoice number is required.");
    assertUniqueProductIds(input.items, "purchase");
    const paymentMethod = validatePaymentMethod(input.paymentMethod ?? "credit") as Purchase["paymentMethod"];
    const purchaseId = input.id || uid();
    const firestore = db;

    if (firebaseMode && firestore) {
      const saved = await callTrustedTransaction<Purchase>("recordPurchase", {
        id: purchaseId,
        invoiceNumber: input.invoiceNumber.trim(),
        ...(input.supplierId ? { supplierId: input.supplierId } : {}),
        items: input.items.map(({ productId, quantity, unitCost }) => ({ productId, quantity, unitCost })),
        discount: input.discount,
        taxRate: input.taxRate,
        paymentMethod,
        amountPaid: input.amountPaid,
        expectedCurrency: state.business.currency,
      });
      toast({ title: "Purchase recorded", description: `${saved.invoiceNumber} added to stock.` });
      return saved;
    }

    const productsById = new Map(state.products.map((product) => [product.id, product]));
    const normalized = input.items.map((item) => {
      const product = productsById.get(item.productId);
      if (!product) throw new Error(`Product not found: ${item.productName}`);
      if (!product.isActive) throw new Error(`${product.name} is archived.`);
      return {
        ...item,
        quantity: validateUnitQuantity(item.quantity, product.unit, `Purchase quantity for ${product.name}`),
        productName: product.name,
        unit: product.unit,
        stockBefore: product.quantity,
      };
    });
    const totals = calculateTotals({ items: normalized, priceField: "unitCost", discount: input.discount, taxRate: input.taxRate, amountPaid: input.amountPaid });
    if (paymentMethod !== "credit" && totals.amountPaid !== totals.total) throw new Error("A non-credit purchase must be paid in full.");
    if (totals.amountPaid < totals.total && !input.supplierId) throw new Error("Select a supplier for an outstanding purchase balance.");
    if (input.supplierId && !state.suppliers.some((supplier) => supplier.id === input.supplierId)) throw new Error("The selected supplier no longer exists.");
    const allocatedCosts = allocatePurchaseDiscount(totals.items, totals.discount);
    const createdAt = now();
    const movements: StockMovement[] = allocatedCosts.map((item, index) => ({
      id: uid(), businessId, productId: item.productId, productName: normalized[index].productName,
      type: "purchase", quantity: item.quantity, previousQuantity: normalized[index].stockBefore,
      newQuantity: roundQuantity(normalized[index].stockBefore + item.quantity),
      unitCost: allocatedCosts[index].effectiveUnitCost, reference: input.invoiceNumber.trim(),
      referenceType: "purchase", referenceId: purchaseId, createdAt, createdBy: user.uid,
    }));
    const purchase: Purchase = {
      id: purchaseId, businessId, invoiceNumber: input.invoiceNumber.trim(),
      ...(input.supplierId ? { supplierId: input.supplierId } : {}),
      items: allocatedCosts.map((item, index) => ({
        productId: item.productId,
        productName: normalized[index].productName,
        quantity: item.quantity,
        unitCost: item.unitCost,
        total: item.total,
        discountAllocated: item.discountAllocated,
        effectiveUnitCost: item.effectiveUnitCost,
      })),
      subtotal: totals.subtotal, discount: totals.discount, tax: totals.tax, total: totals.total,
      paymentMethod, amountPaid: totals.amountPaid,
      stockMovementIds: movements.map((movement) => movement.id), createdAt,
    };
    setState((current) => {
      const next = {
        ...current,
        business: { ...current.business, currencyLocked: true },
        purchases: [purchase, ...current.purchases],
        products: current.products.map((product) => {
          const index = totals.items.findIndex((line) => line.productId === product.id);
          if (index < 0) return product;
          const item = totals.items[index];
          return {
            ...product,
            quantity: movements[index].newQuantity ?? roundQuantity(product.quantity + item.quantity),
            costPrice: calculateWeightedAverageCost({
              currentQuantity: product.quantity,
              currentUnitCost: product.costPrice,
              receivedQuantity: item.quantity,
              receivedUnitCost: allocatedCosts[index].effectiveUnitCost,
            }),
            lastStockMovementId: movements[index].id,
          };
        }),
        movements: [...movements, ...current.movements],
      };
      persistLocal(next);
      return next;
    });
    return purchase;
  }, [assertBusinessWriteAccess, businessId, firebaseMode, persistLocal, state.business.currency, state.products, state.suppliers, toast, user]);

  const recordAccountPayment = useCallback(
    async (input: Omit<AccountPayment, "id" | "businessId" | "createdAt" | "allocations" | "allocationMethod"> & { id?: string }) => {
      assertBusinessWriteAccess();
      const amount = validatePaymentAmount(input.amount);
      if (input.partyType !== "customer" && input.partyType !== "supplier") throw new Error("Payment party type is invalid.");
      if (!input.partyId) throw new Error("Select a customer or supplier before recording a payment.");
      const paymentMethod = validatePaymentMethod(input.paymentMethod) as AccountPayment["paymentMethod"];
      const basePayment: AccountPayment = {
        id: input.id || uid(), businessId, partyType: input.partyType, partyId: input.partyId, amount,
        paymentMethod, createdAt: now(), ...(user?.uid ? { createdBy: user.uid } : {}),
        ...(input.reference?.trim() ? { reference: input.reference.trim() } : {}),
        ...(input.note?.trim() ? { note: input.note.trim() } : {}),
      };
      const firestore = db;
      let savedPayment: AccountPayment;
      if (firebaseMode && firestore) {
        savedPayment = await callTrustedTransaction<AccountPayment>("recordAccountPayment", {
          ...stripUndefined(basePayment),
          expectedCurrency: state.business.currency,
        });
      } else {
        const transactions = input.partyType === "customer" ? state.sales : state.purchases;
        const allocations = allocateAccountPayment(transactions, state.payments, input.partyType, input.partyId, amount, state.creditNotes);
        savedPayment = { ...basePayment, allocations, allocationMethod: "oldest-first" };
        setState((current) => { const next = { ...current, payments: [savedPayment, ...current.payments] }; persistLocal(next); return next; });
      }
      toast({ title: "Payment recorded", description: `${CURRENCY_SYMBOLS[state.business.currency]}${savedPayment.amount.toFixed(2)} allocated across ${savedPayment.allocations?.length ?? 0} invoice(s), oldest first.` });
      return savedPayment;
    },
    [assertBusinessWriteAccess, businessId, firebaseMode, persistLocal, state.business.currency, state.payments, state.purchases, state.sales, toast, user?.uid],
  );

  const updateBusiness = useCallback(
    async (
      patch: Partial<
        Pick<Business, "name" | "phone" | "email" | "address" | "taxNumber" | "logoUrl">
      >,
    ) => {
      // Currency is deliberately handled by setCurrency so it cannot bypass
      // the historical-transaction lock from the profile-save path.
      if (firebaseMode && db)
        await setDoc(doc(db, "businesses", businessId), stripUndefined(patch), { merge: true });
      else
        setState((s) => {
          const next = { ...s, business: { ...s.business, ...patch } };
          persistLocal(next);
          return next;
        });
      toast({ title: "Business profile saved" });
    },
    [businessId, firebaseMode, persistLocal, toast],
  );

  const setCurrency = useCallback(
    async (currency: Currency) => {
      if (currency === state.business.currency) return;
      const hasLocalFinancialActivity = state.products.length > 0
        || state.sales.length > 0
        || state.purchases.length > 0
        || state.payments.length > 0
        || state.customers.some((customer) => Number(customer.balance) > 0)
        || state.suppliers.some((supplier) => Number(supplier.balance) > 0);
      if (!firebaseMode || !db) {
        if (hasLocalFinancialActivity) {
          throw new Error("Workspace currency is locked because priced products, budgets or financial records already exist. Historical amounts cannot be relabelled safely.");
        }
        setState((s) => {
          const next = { ...s, business: { ...s.business, currency } };
          persistLocal(next);
          return next;
        });
        return;
      }

      const firestore = db;
      const businessRef = doc(firestore, "businesses", businessId);
      const financialCollections = ["products", "sales", "purchases", "payments", "expenses"];
      const businessSnapshotBeforeCheck = await getDoc(businessRef);
      const snapshots = await Promise.all(financialCollections.map((name) =>
        getDocs(query(collection(firestore, "businesses", businessId, name), limit(1))),
      ));
      const hasSavedBudget = Number(businessSnapshotBeforeCheck.data()?.monthlyBudget ?? 0) > 0;
      const hasHistoricalActivity = snapshots.some((snapshot) => !snapshot.empty);

      if (hasSavedBudget || hasHistoricalActivity || hasLocalFinancialActivity) {
        // Migrate older workspaces to the permanent lock before returning the
        // validation error. The rules allow setting this flag, never clearing it.
        await runTransaction(firestore, async (transaction) => {
          const businessSnapshot = await transaction.get(businessRef);
          if (!businessSnapshot.exists()) throw new Error("Business workspace could not be found.");
          if (businessSnapshot.data().currencyLocked !== true) {
            transaction.update(businessRef, { currencyLocked: true });
          }
        });
        throw new Error("Workspace currency is locked because priced products, budgets or financial records already exist. Historical amounts cannot be relabelled safely.");
      }

      // This transaction shares a write-conflict point with sale, purchase and
      // payment creation. If the first financial transaction wins the race,
      // currency changes are rejected; if this update wins, the later record
      // is created in the new workspace currency.
      await runTransaction(firestore, async (transaction) => {
        const businessSnapshot = await transaction.get(businessRef);
        if (!businessSnapshot.exists()) throw new Error("Business workspace could not be found.");
        if (businessSnapshot.data().currencyLocked === true) {
          throw new Error("Workspace currency is locked because priced products, budgets or financial records already exist. Historical amounts cannot be relabelled safely.");
        }
        transaction.update(businessRef, { currency });
      });
    },
    [businessId, firebaseMode, persistLocal, state.business.currency, state.customers, state.products.length, state.payments.length, state.purchases.length, state.sales.length, state.suppliers],
  );

  const value = useMemo<InventoryContextValue>(
    () => ({
      ...state,
      loading,
      categories: DEFAULT_CATEGORIES,
      currencySymbol: CURRENCY_SYMBOLS[state.business.currency],
      addProduct,
      updateProduct,
      deleteProduct,
      adjustStock,
      recordSale,
      recordPurchase,
      addSupplier,
      addCustomer,
      recordAccountPayment,
      setCurrency,
      updateBusiness,
    }),
    [
      state,
      loading,
      addProduct,
      updateProduct,
      deleteProduct,
      adjustStock,
      recordSale,
      recordPurchase,
      addSupplier,
      addCustomer,
      recordAccountPayment,
      setCurrency,
      updateBusiness,
    ],
  );

  return (
    <InventoryContext.Provider value={value}>
      {children}
    </InventoryContext.Provider>
  );
}

export function useInventory() {
  const value = useContext(InventoryContext);
  if (!value)
    throw new Error("useInventory must be used inside InventoryProvider");
  return value;
}
