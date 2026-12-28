"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState, ReactNode } from "react";
import { collection, doc, onSnapshot, runTransaction } from "firebase/firestore";
import { Expense, Currency } from "@/types";
import { db } from "@/lib/firebase";
import { useAuth } from "@/context/auth-context";
import { useInventory } from "@/context/inventory-context";
import { useToast } from "@/hooks/use-toast";
import { businessWritesAllowed } from "@/lib/subscription-policy.mjs";
import { callTrustedTransaction } from "@/lib/trusted-transactions";

interface AppContextType {
  expenses: Expense[];
  addExpense: (expense: Omit<Expense, "id">) => Promise<void>;
  updateExpense: (expense: Expense) => Promise<void>;
  deleteExpense: (id: string) => Promise<void>;
  budget: number;
  setBudget: (amount: number) => Promise<void>;
  openAddExpense: boolean;
  setOpenAddExpense: (open: boolean) => void;
  expenseToEdit: Expense | null;
  setExpenseToEdit: (expense: Expense | null) => void;
  openScanReceipt: boolean;
  setOpenScanReceipt: (open: boolean) => void;
  currency: Currency;
  currencyLocked: boolean;
  setCurrency: (currency: Currency) => Promise<void>;
  loading: boolean;
}

export const AppContext = createContext<AppContextType>({
  expenses: [], addExpense: async () => {}, updateExpense: async () => {}, deleteExpense: async () => {},
  budget: 2000, setBudget: async () => {}, openAddExpense: false, setOpenAddExpense: () => {},
  expenseToEdit: null, setExpenseToEdit: () => {}, openScanReceipt: false, setOpenScanReceipt: () => {},
  currency: "KES", currencyLocked: false, setCurrency: async () => {}, loading: true,
});

const localKey = (id: string) => `finai:${id || "guest"}:finance:v1`;
type LocalFinance = { expenses: Expense[]; budget: number; budgetConfigured?: boolean; currencyLocked?: boolean };

export const AppProvider = ({ children }: { children: ReactNode }) => {
  const { user } = useAuth();
  const { business, loading: inventoryLoading, setCurrency: persistCurrency } = useInventory();
  const { toast } = useToast();
  const businessId = user?.uid ?? "";
  const firebaseConfiguredForUser = Boolean(db && user && businessId);
  const cloudReady = firebaseConfiguredForUser && !inventoryLoading && business.id === businessId;
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [budget, setBudgetState] = useState(2000);
  const [budgetConfigured, setBudgetConfigured] = useState(false);
  const [localCurrencyLocked, setLocalCurrencyLocked] = useState(false);
  const [loading, setLoading] = useState(true);
  const [openAddExpense, setOpenAddExpense] = useState(false);
  const [openScanReceipt, setOpenScanReceipt] = useState(false);
  const [expenseToEdit, setExpenseToEdit] = useState<Expense | null>(null);
  const currency = business.currency || "KES";

  useEffect(() => {
    // Wait for trusted workspace provisioning and owner verification before
    // subscribing to business-scoped finance collections.
    if (firebaseConfiguredForUser && !cloudReady) {
      setLoading(true);
      return;
    }
    if (cloudReady && db) {
      setLoading(true);
      const expensesRef = collection(db, "businesses", businessId, "expenses");
      const unsubExpenses = onSnapshot(expensesRef, (snap) => {
        setExpenses(snap.docs.map((item) => ({ ...item.data(), id: item.id } as Expense)));
        setLoading(false);
      }, (error) => {
        console.error("Expense sync failed", error);
        setLoading(false);
        toast({ variant: "destructive", title: "Expenses could not sync", description: "Check your connection and workspace permissions, then retry." });
      });
      const unsubBusiness = onSnapshot(doc(db, "businesses", businessId), (snap) => {
        const value = snap.data()?.monthlyBudget;
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          setBudgetState(value);
          setBudgetConfigured(true);
        } else {
          setBudgetState(2000);
          setBudgetConfigured(false);
        }
        setLocalCurrencyLocked(snap.data()?.currencyLocked === true);
      }, (error) => console.error("Budget sync failed", error));
      return () => { unsubExpenses(); unsubBusiness(); };
    }
    if (typeof window !== "undefined") {
      try {
        const saved = localStorage.getItem(localKey(businessId));
        const parsed = saved ? JSON.parse(saved) as Partial<LocalFinance> : {};
        const restoredExpenses = Array.isArray(parsed.expenses) ? parsed.expenses : [];
        const restoredBudget = typeof parsed.budget === "number" && parsed.budget >= 0 ? parsed.budget : 2000;
        const restoredBudgetConfigured = parsed.budgetConfigured === true;
        setExpenses(restoredExpenses);
        setBudgetState(restoredBudget);
        setBudgetConfigured(restoredBudgetConfigured);
        setLocalCurrencyLocked(parsed.currencyLocked === true || restoredExpenses.length > 0 || (restoredBudgetConfigured && restoredBudget > 0));
      } catch { setExpenses([]); setBudgetState(2000); setBudgetConfigured(false); setLocalCurrencyLocked(false); }
    }
    setLoading(false);
  }, [businessId, cloudReady, firebaseConfiguredForUser, toast]);

  const assertFinanceWriteAccess = useCallback(() => {
    if (firebaseConfiguredForUser && !cloudReady) {
      throw new Error("Your business workspace is still loading. Wait for sync to finish, then retry so the expense or budget is saved to the correct workspace.");
    }
    if (cloudReady && !businessWritesAllowed(business.subscription)) {
      throw new Error("Your free trial has ended. Existing financial records remain available, but changes are paused until you subscribe to a plan.");
    }
  }, [business.subscription, cloudReady, firebaseConfiguredForUser]);

  const persistLocal = useCallback((nextExpenses: Expense[], nextBudget = budget, nextBudgetConfigured = budgetConfigured, nextCurrencyLocked = localCurrencyLocked) => {
    if (!cloudReady && typeof window !== "undefined") {
      try { localStorage.setItem(localKey(businessId), JSON.stringify({ expenses: nextExpenses, budget: nextBudget, budgetConfigured: nextBudgetConfigured, currencyLocked: nextCurrencyLocked })); }
      catch (error) { console.error("Local finance persistence failed", error); throw new Error("Could not save locally. Check available browser storage."); }
    }
  }, [businessId, budget, budgetConfigured, cloudReady, localCurrencyLocked]);

  const addExpense = useCallback(async (input: Omit<Expense, "id">) => {
    assertFinanceWriteAccess();
    const amount = Number(input.amount);
    const merchant = input.merchant.trim();
    if (!merchant || !Number.isFinite(amount) || amount <= 0 || !input.category || !input.date) throw new Error("Enter a merchant, category, valid date and amount greater than zero.");
    const expense: Expense = { ...input, amount, merchant, id: crypto.randomUUID() };
    if (cloudReady && db) {
      await callTrustedTransaction<Expense>("recordExpense", {
        ...expense,
        expectedCurrency: currency,
      });
    } else {
      setLocalCurrencyLocked(true);
      setExpenses((current) => { const next = [expense, ...current]; persistLocal(next, budget, budgetConfigured, true); return next; });
    }
    toast({ title: "Expense added", description: `${expense.merchant} has been saved.` });
  }, [assertFinanceWriteAccess, businessId, budget, budgetConfigured, cloudReady, currency, persistLocal, toast]);

  const updateExpense = useCallback(async (expense: Expense) => {
    assertFinanceWriteAccess();
    const amount = Number(expense.amount);
    const merchant = expense.merchant.trim();
    if (!expense.id || !merchant || !Number.isFinite(amount) || amount <= 0 || !expense.category || !expense.date) throw new Error("Enter a merchant, category, valid date and amount greater than zero.");
    const clean = { ...expense, amount, merchant };
    if (cloudReady && db) {
      await callTrustedTransaction<Expense>("updateExpenseRecord", {
        ...clean,
        expectedCurrency: currency,
      });
    } else {
      setLocalCurrencyLocked(true);
      setExpenses((current) => { const next = current.map((item) => item.id === expense.id ? clean : item); persistLocal(next, budget, budgetConfigured, true); return next; });
    }
    toast({ title: "Expense updated", description: `${merchant} has been saved.` });
  }, [assertFinanceWriteAccess, businessId, budget, budgetConfigured, cloudReady, currency, persistLocal, toast]);

  const deleteExpense = useCallback(async (id: string) => {
    assertFinanceWriteAccess();
    if (!id) throw new Error("Expense ID is missing.");
    if (cloudReady && db) await callTrustedTransaction("voidExpenseRecord", { id, reason: "Voided by business owner" });
    else setExpenses((current) => { const next = current.filter((item) => item.id !== id); persistLocal(next); return next; });
    toast({
      title: cloudReady ? "Expense voided" : "Expense removed",
      description: cloudReady
        ? "The original record remains in history and any linked cashbook posting has been reversed."
        : "The browser-only expense was removed.",
    });
  }, [assertFinanceWriteAccess, businessId, cloudReady, persistLocal, toast]);

  const setBudget = useCallback(async (amount: number) => {
    assertFinanceWriteAccess();
    if (!Number.isFinite(amount) || amount < 0) throw new Error("Budget must be a valid non-negative amount.");
    if (cloudReady && db) {
      const businessRef = doc(db, "businesses", businessId);
      await runTransaction(db, async (transaction) => {
        const businessSnapshot = await transaction.get(businessRef);
        if (!businessSnapshot.exists()) throw new Error("Business workspace could not be found.");
        if (businessSnapshot.data().currency !== currency) throw new Error("Workspace currency changed in another session. Refresh and review the budget before saving.");
        transaction.update(businessRef, { monthlyBudget: amount, ...(amount > 0 ? { currencyLocked: true } : {}) });
      });
    } else {
      const nextLock = localCurrencyLocked || amount > 0;
      setBudgetState(amount);
      setBudgetConfigured(true);
      setLocalCurrencyLocked(nextLock);
      persistLocal(expenses, amount, true, nextLock);
    }
    setBudgetState(amount);
    setBudgetConfigured(true);
    toast({ title: "Budget saved", description: "Your monthly budget has been saved." });
  }, [assertFinanceWriteAccess, businessId, cloudReady, currency, expenses, localCurrencyLocked, persistLocal, toast]);

  const currencyLocked = business.currencyLocked === true || localCurrencyLocked || expenses.length > 0 || (budgetConfigured && budget > 0);
  const setCurrency = useCallback(async (nextCurrency: Currency) => {
    if (nextCurrency === currency) return;
    if (currencyLocked) {
      throw new Error("Workspace currency is locked because currency-bearing records already exist. Historical amounts cannot be relabelled safely.");
    }
    // In cloud mode inventory-context performs a fresh Firestore preflight for
    // products, sales, purchases, payments and expenses and enforces the lock transactionally.
    await persistCurrency(nextCurrency);
  }, [currency, currencyLocked, persistCurrency]);

  const value = useMemo(() => ({ expenses, addExpense, updateExpense, deleteExpense, budget, setBudget, openAddExpense, setOpenAddExpense, expenseToEdit, setExpenseToEdit, openScanReceipt, setOpenScanReceipt, currency, currencyLocked, setCurrency, loading }), [expenses, addExpense, updateExpense, deleteExpense, budget, setBudget, openAddExpense, expenseToEdit, openScanReceipt, currency, currencyLocked, setCurrency, loading]);
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export const useApp = () => useContext(AppContext);
