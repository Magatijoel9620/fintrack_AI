"use client";

import { useDeferredValue, useEffect, useMemo, useState, type ChangeEvent } from "react";
import { collection, limit, onSnapshot, orderBy, query, where } from "firebase/firestore";
import { Banknote, FileSpreadsheet, Landmark, Plus, Wallet } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useInventory } from "@/context/inventory-context";
import { useApp } from "@/context/app-context";
import { db } from "@/lib/firebase";
import { callTrustedTransaction } from "@/lib/trusted-transactions";
import { useToast } from "@/hooks/use-toast";
import type { AuditEvent, BankStatementImport, BankStatementLine, CashSession, FinancialAccount, FinancialAccountEntry, PaymentMethod, PurchaseReturn, SalesReturn } from "@/types";
import { DataListPagination, DataListToolbar } from "@/components/inventory/data-list-controls";
import { usePaginatedList } from "@/hooks/use-paginated-list";

type SourceType = "sale" | "purchase" | "payment" | "expense" | "sales-return" | "purchase-return" | "manual";
type Candidate = { key: string; sourceType: SourceType; sourceId: string; label: string; amount: number; direction: "in" | "out"; paymentMethod?: string; createdAt: string };

const money = (value: number, symbol: string) => `${symbol}${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dateTime = (value?: string) => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString() : "—";
const makeId = (prefix: string) => `${prefix}-${crypto.randomUUID().replaceAll("-", "")}`;

function parseCsvRow(row: string): string[] {
  const result: string[] = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < row.length; index += 1) {
    const char = row[index];
    if (char === '"' && quoted && row[index + 1] === '"') { value += '"'; index += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) { result.push(value.trim()); value = ""; }
    else value += char;
  }
  result.push(value.trim());
  return result;
}

function parseStatementCsv(raw: string) {
  const rows = raw.split(/\r?\n/).filter((line) => line.trim());
  if (rows.length < 2) throw new Error("Paste a CSV with a header and at least one statement row.");
  const headers = parseCsvRow(rows[0]).map((value) => value.toLowerCase().replace(/[ _-]+/g, ""));
  const index = (...names: string[]) => headers.findIndex((header) => names.includes(header));
  const dateIndex = index("date", "postedat", "transactiondate", "valuedate");
  const descriptionIndex = index("description", "details", "narrative", "transactiondetails");
  const amountIndex = index("amount", "value", "transactionamount");
  const directionIndex = index("direction", "type", "debitcredit", "drcr");
  const referenceIndex = index("reference", "ref", "transactionid", "externalreference");
  if (dateIndex < 0 || descriptionIndex < 0 || amountIndex < 0) {
    throw new Error("CSV needs Date, Description and Amount columns. Direction and Reference are optional.");
  }
  return rows.slice(1).map((row, rowNumber) => {
    const cells = parseCsvRow(row);
    const dateRaw = cells[dateIndex] ?? "";
    // Date-only statements represent the user's full local calendar day.
    // Use end-of-day for period cutoffs, then normalize to UTC for storage.
    const postedDate = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? new Date(`${dateRaw}T23:59:59.999`).toISOString() : new Date(dateRaw).toISOString();
    const amountRaw = (cells[amountIndex] ?? "").replace(/[\s,]/g, "").replace(/^[^0-9(+-]+/, "");
    const signedAmount = Number(amountRaw.replace(/[()]/g, (part) => part === "(" ? "-" : ""));
    if (!Number.isFinite(signedAmount) || signedAmount === 0) throw new Error(`Row ${rowNumber + 2} has an invalid amount.`);
    const rawDirection = (cells[directionIndex] ?? "").toLowerCase();
    const direction = /^(out|debit|dr|withdrawal|payment)$/.test(rawDirection) ? "out"
      : /^(in|credit|cr|deposit|receipt)$/.test(rawDirection) ? "in"
      : signedAmount < 0 ? "out" : "in";
    return {
      postedAt: postedDate,
      description: (cells[descriptionIndex] ?? "").slice(0, 180) || `Statement line ${rowNumber + 2}`,
      amount: Math.abs(signedAmount), direction,
      externalReference: referenceIndex >= 0 ? (cells[referenceIndex] ?? "").slice(0, 100) : "",
    };
  });
}

export default function TreasuryView() {
  const { business, sales, purchases, payments, salesReturns, purchaseReturns, currencySymbol } = useInventory();
  const { expenses } = useApp();
  const { toast } = useToast();
  const [accounts, setAccounts] = useState<FinancialAccount[]>([]);
  const [entries, setEntries] = useState<FinancialAccountEntry[]>([]);
  const [sessions, setSessions] = useState<CashSession[]>([]);
  const [statementLines, setStatementLines] = useState<BankStatementLine[]>([]);
  const [statementImports, setStatementImports] = useState<BankStatementImport[]>([]);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [accountName, setAccountName] = useState("");
  const [accountType, setAccountType] = useState<"cash" | "mpesa" | "bank">("cash");
  const [bankMethod, setBankMethod] = useState<"card" | "other">("card");
  const [openingBalance, setOpeningBalance] = useState("0");
  const [openingBalanceDate, setOpeningBalanceDate] = useState(new Date().toISOString().slice(0, 10));
  const [entryDirection, setEntryDirection] = useState<"in" | "out">("out");
  const [entryType, setEntryType] = useState("other");
  const [entryAmount, setEntryAmount] = useState("");
  const [entryDescription, setEntryDescription] = useState("");
  const [entryReference, setEntryReference] = useState("");
  const [openingFloat, setOpeningFloat] = useState("");
  const [closingCounted, setClosingCounted] = useState("");
  const [cashNote, setCashNote] = useState("");
  const [csvText, setCsvText] = useState("");
  const [statementOpeningBalance, setStatementOpeningBalance] = useState("");
  const [statementClosingBalance, setStatementClosingBalance] = useState("");
  const [selectedStatementCandidate, setSelectedStatementCandidate] = useState<Record<string, string>>({});
  const [adjustmentReasons, setAdjustmentReasons] = useState<Record<string, string>>({});
  const [entryQuery, setEntryQuery] = useState("");
  const [statementQuery, setStatementQuery] = useState("");
  const [statementStatus, setStatementStatus] = useState("all");
  const [auditQuery, setAuditQuery] = useState("");
  const deferredEntryQuery = useDeferredValue(entryQuery);
  const deferredStatementQuery = useDeferredValue(statementQuery);
  const deferredAuditQuery = useDeferredValue(auditQuery);

  useEffect(() => {
    if (!db || !business.id) { setLoading(false); return; }
    setLoading(true);
    const root = `businesses/${business.id}`;
    const unsubs = [
      onSnapshot(collection(db, root, "financialAccounts"), (snapshot) => {
        const next = snapshot.docs.map((item) => ({ ...item.data(), id: item.id } as FinancialAccount));
        setAccounts(next.sort((a, b) => a.name.localeCompare(b.name)));
        setSelectedAccountId((current) => current && next.some((item) => item.id === current) ? current : next[0]?.id ?? "");
        setLoading(false);
      }, (error) => { setLoading(false); toast({ variant: "destructive", title: "Financial accounts could not load", description: error.message }); }),
      onSnapshot(query(collection(db, root, "cashSessions"), orderBy("openedAt", "desc"), limit(60)), (snapshot) => setSessions(snapshot.docs.map((item) => ({ ...item.data(), id: item.id } as CashSession))), (error) => toast({ variant: "destructive", title: "Cash sessions could not load", description: error.message })),
      onSnapshot(query(collection(db, root, "statementImports"), orderBy("importedAt", "desc"), limit(30)), (snapshot) => setStatementImports(snapshot.docs.map((item) => ({ ...item.data(), id: item.id } as BankStatementImport))), (error) => toast({ variant: "destructive", title: "Statement imports could not load", description: error.message })),
      onSnapshot(query(collection(db, root, "auditEvents"), orderBy("occurredAt", "desc"), limit(100)), (snapshot) => setAuditEvents(snapshot.docs.map((item) => ({ ...item.data(), id: item.id } as AuditEvent))), (error) => toast({ variant: "destructive", title: "Audit history could not load", description: error.message })),
    ];
    return () => unsubs.forEach((unsubscribe) => unsubscribe());
  }, [business.id, toast]);

  const recentStatementImportIds = statementImports.filter((item) => item.accountId === selectedAccountId).slice(0, 5).map((item) => item.id);
  const statementImportKey = recentStatementImportIds.join("|");

  useEffect(() => {
    if (!db || !business.id || recentStatementImportIds.length === 0) { setStatementLines([]); return; }
    // Capture the narrowed Firestore instance before entering the map callback;
    // TypeScript otherwise widens the imported nullable `db` inside the closure.
    const firestore = db;
    const root = `businesses/${business.id}`;
    const importIds = [...recentStatementImportIds];
    const unsubscribers = importIds.map((importId) => onSnapshot(
      query(collection(firestore, root, "bankStatementLines"), where("importId", "==", importId), limit(300)),
      (snapshot) => {
        const rows = snapshot.docs.map((item) => ({ ...item.data(), id: item.id } as BankStatementLine));
        setStatementLines((current) => [...current.filter((line) => line.importId !== importId), ...rows]);
      },
      (error) => toast({ variant: "destructive", title: "Statement lines could not load", description: error.message }),
    ));
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  // Subscribe to each of the five most recent imports independently so every
  // import can load its full 300-line limit instead of sharing one global cap.
  }, [business.id, statementImportKey, toast]);

  useEffect(() => {
    if (!db || !business.id || !selectedAccountId) { setEntries([]); return; }
    return onSnapshot(query(collection(db, "businesses", business.id, "financialAccounts", selectedAccountId, "entries"), orderBy("createdAt", "desc"), limit(300)), (snapshot) => {
      setEntries(snapshot.docs.map((item) => ({ ...item.data(), id: item.id } as FinancialAccountEntry)));
    }, (error) => toast({ variant: "destructive", title: "Account ledger could not load", description: error.message }));
  }, [business.id, selectedAccountId, toast]);

  const selectedAccount = accounts.find((account) => account.id === selectedAccountId);
  const activeSession = sessions.find((session) => session.accountId === selectedAccountId && session.status === "open");
  const accountLines = statementLines.filter((line) => line.accountId === selectedAccountId);
  const filteredEntries = useMemo(() => {
    const needle = deferredEntryQuery.trim().toLocaleLowerCase();
    return entries.filter((entry) => !needle || `${entry.description} ${entry.entryType} ${entry.sourceType} ${entry.sourceId} ${entry.statementLineId ?? ""} ${entry.cashSessionId ?? ""} ${entry.paymentMethod ?? ""}`.toLocaleLowerCase().includes(needle));
  }, [entries, deferredEntryQuery]);
  const entryPagination = usePaginatedList(filteredEntries, 10);
  const filteredStatementLines = useMemo(() => {
    const needle = deferredStatementQuery.trim().toLocaleLowerCase();
    return accountLines.filter((line) => (statementStatus === "all" || line.status === statementStatus)
      && (!needle || `${line.description} ${line.externalReference ?? ""} ${line.status}`.toLocaleLowerCase().includes(needle)));
  }, [accountLines, deferredStatementQuery, statementStatus]);
  const statementPagination = usePaginatedList(filteredStatementLines, 10);
  const filteredAuditEvents = useMemo(() => {
    const needle = deferredAuditQuery.trim().toLocaleLowerCase();
    return auditEvents.filter((event) => !needle || `${event.action} ${event.entityType} ${event.entityId} ${Object.entries(event.summary ?? {}).map(([key, value]) => `${key} ${String(value)}`).join(" ")}`.toLocaleLowerCase().includes(needle));
  }, [auditEvents, deferredAuditQuery]);
  const auditPagination = usePaginatedList(filteredAuditEvents, 10);
  const candidates = useMemo<Candidate[]>(() => {
    const result: Candidate[] = [];
    for (const item of sales) if (Number(item.amountPaid) > 0 && !item.reversedAt) result.push({ key: `sale:${item.id}`, sourceType: "sale", sourceId: item.id, label: `Sale ${item.invoiceNumber}`, amount: Number(item.amountPaid), direction: "in", paymentMethod: item.paymentMethod, createdAt: item.createdAt });
    for (const item of purchases) if (Number(item.amountPaid) > 0 && !item.reversedAt) result.push({ key: `purchase:${item.id}`, sourceType: "purchase", sourceId: item.id, label: `Purchase ${item.invoiceNumber}`, amount: Number(item.amountPaid), direction: "out", paymentMethod: item.paymentMethod, createdAt: item.createdAt });
    for (const item of payments) result.push({ key: `payment:${item.id}`, sourceType: "payment", sourceId: item.id, label: `${item.partyType === "customer" ? "Customer collection" : "Supplier payment"} · ${item.reference || item.id.slice(0, 8)}`, amount: Number(item.amount), direction: item.partyType === "customer" ? "in" : "out", paymentMethod: item.paymentMethod, createdAt: item.createdAt });
    for (const item of expenses) {
      if (item.voided || !Number.isFinite(Number(item.amount)) || Number(item.amount) <= 0 || !item.paymentMethod || item.paymentMethod === "credit") continue;
      // Expenses created by older records may not have `createdAt`. Prefer the
      // business date at local midday, then fall back to the creation timestamp.
      const rawExpenseDate = item.date?.trim()
        ? (/^\d{4}-\d{2}-\d{2}$/.test(item.date) ? `${item.date}T12:00:00` : item.date)
        : item.createdAt;
      if (!rawExpenseDate) continue; // No reliable date means no safe auto-match candidate.
      const expenseDate = new Date(rawExpenseDate);
      if (!Number.isFinite(expenseDate.getTime())) continue;
      result.push({
        key: `expense:${item.id}`,
        sourceType: "expense",
        sourceId: item.id,
        label: `Expense · ${item.merchant}`,
        amount: Number(item.amount),
        direction: "out",
        paymentMethod: item.paymentMethod,
        createdAt: expenseDate.toISOString(),
      });
    }
    for (const item of salesReturns as SalesReturn[]) if (Number(item.refundAmount) > 0) result.push({ key: `sales-return:${item.id}`, sourceType: "sales-return", sourceId: item.id, label: `Customer refund · ${item.invoiceNumber}`, amount: Number(item.refundAmount), direction: "out", paymentMethod: item.refundMethod, createdAt: item.createdAt });
    for (const item of purchaseReturns as PurchaseReturn[]) if (Number(item.refundAmount) > 0) result.push({ key: `purchase-return:${item.id}`, sourceType: "purchase-return", sourceId: item.id, label: `Supplier refund · ${item.invoiceNumber}`, amount: Number(item.refundAmount), direction: "in", paymentMethod: item.refundMethod, createdAt: item.createdAt });
    for (const item of entries) if (item.sourceType === "manual" && !item.reconciled) result.push({ key: `manual:${item.id}`, sourceType: "manual", sourceId: item.id, label: `Manual entry · ${item.description}`, amount: Number(item.amount), direction: item.direction, paymentMethod: selectedAccount?.paymentMethod, createdAt: item.createdAt });
    return result;
  }, [sales, purchases, payments, expenses, salesReturns, purchaseReturns, entries, selectedAccount]);

  const candidatesFor = (line: BankStatementLine) => candidates.filter((candidate) => {
    if (candidate.direction !== line.direction || candidate.paymentMethod !== line.paymentMethod) return false;
    if (Math.abs(candidate.amount - Number(line.amount)) > 0.01) return false;
    const drift = Math.abs(new Date(candidate.createdAt).getTime() - new Date(line.postedAt).getTime()) / 86_400_000;
    return Number.isFinite(drift) && drift <= 7;
  });

  const invoke = async (name: string, payload: Record<string, unknown>, success: string) => {
    if (saving) return;
    setSaving(true);
    try { await callTrustedTransaction(name, { ...payload, expectedCurrency: business.currency }); toast({ title: success }); }
    catch (error) { toast({ variant: "destructive", title: "Could not complete operation", description: error instanceof Error ? error.message : "Please review the details and retry." }); }
    finally { setSaving(false); }
  };

  const createAccount = async () => {
    const amount = Number(openingBalance);
    if (!accountName.trim() || !Number.isFinite(amount) || amount < 0) return;
    const method: PaymentMethod = accountType === "cash" ? "cash" : accountType === "mpesa" ? "mpesa" : bankMethod;
    await invoke("createFinancialAccount", { id: makeId("account"), name: accountName.trim(), type: accountType, paymentMethod: method, openingBalance: amount, openingBalanceDate }, "Financial account created.");
    setAccountName(""); setOpeningBalance("0");
  };

  const addEntry = async () => {
    const amount = Number(entryAmount);
    if (!selectedAccountId || !Number.isFinite(amount) || amount <= 0 || !entryDescription.trim()) return;
    await invoke("recordAccountEntry", { id: makeId("entry"), accountId: selectedAccountId, direction: entryDirection, entryType, amount, description: entryDescription.trim(), reference: entryReference.trim() || undefined }, "Ledger entry recorded.");
    setEntryAmount(""); setEntryDescription(""); setEntryReference("");
  };

  const openSession = async () => {
    const amount = Number(openingFloat);
    if (!selectedAccountId || !Number.isFinite(amount) || amount < 0) return;
    await invoke("openCashSession", { id: makeId("cash-session"), accountId: selectedAccountId, openingFloat: amount, note: cashNote.trim() }, "Cash drawer opened.");
    setCashNote(""); setClosingCounted("");
  };

  const closeSession = async () => {
    if (!activeSession) return;
    const amount = Number(closingCounted);
    if (!Number.isFinite(amount) || amount < 0) return;
    await invoke("closeCashSession", { id: activeSession.id, closingCounted: amount, note: cashNote.trim() }, "Cash drawer closed. Review the recorded variance.");
    setCashNote("");
  };

  const importStatement = async () => {
    if (!selectedAccountId) return;
    try {
      const lines = parseStatementCsv(csvText);
      const opening = Number(statementOpeningBalance);
      const closing = Number(statementClosingBalance);
      if (!Number.isFinite(opening) || opening < 0 || !Number.isFinite(closing) || closing < 0) throw new Error("Enter the statement opening and closing balances.");
      await invoke("importBankStatement", { id: makeId("statement"), accountId: selectedAccountId, lines, statementOpeningBalance: opening, statementClosingBalance: closing }, `${lines.length} statement lines imported.`);
      setCsvText(""); setStatementOpeningBalance(""); setStatementClosingBalance("");
    } catch (error) { toast({ variant: "destructive", title: "Statement import failed", description: error instanceof Error ? error.message : "Check the CSV columns." }); }
  };

  const onFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 2_000_000) { toast({ variant: "destructive", title: "CSV is too large", description: "Select a CSV file smaller than 2 MB." }); event.target.value = ""; return; }
    const reader = new FileReader();
    reader.onload = () => setCsvText(String(reader.result ?? ""));
    reader.onerror = () => toast({ variant: "destructive", title: "Could not read CSV", description: "Try selecting the file again." });
    reader.readAsText(file);
  };

  const matchLine = async (line: BankStatementLine) => {
    const key = selectedStatementCandidate[line.id] ?? "";
    const [sourceType, sourceId] = key.split(":");
    if (!sourceType || !sourceId) return;
    await invoke("matchStatementLine", { lineId: line.id, sourceType, sourceId }, "Statement line matched and reconciled.");
  };

  const excludeLine = async (line: BankStatementLine) => {
    const reason = adjustmentReasons[line.id]?.trim();
    if (!reason) { toast({ variant: "destructive", title: "Reason required", description: "Explain why this statement line is excluded." }); return; }
    await invoke("excludeStatementLine", { lineId: line.id, reason }, "Statement line excluded with an audit note.");
  };

  const recordAdjustment = async (line: BankStatementLine) => {
    const reason = adjustmentReasons[line.id]?.trim();
    if (!reason) { toast({ variant: "destructive", title: "Explanation required", description: "Describe the missing or unrecorded transaction." }); return; }
    await invoke("recordStatementAdjustment", { lineId: line.id, reason }, "Missing cashbook movement recorded and matched.");
  };

  const finalizeReconciliation = async (statement: BankStatementImport) => {
    await invoke("finalizeStatementReconciliation", { importId: statement.id }, "Statement reconciliation calculated. Review any remaining difference or exclusions.");
  };

  const unmatchedCount = accountLines.filter((line) => line.status === "unmatched").length;
  const matchedCount = accountLines.filter((line) => line.status === "matched").length;

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[.16em] text-primary">Cash control</p>
          <h2 className="mt-1 text-2xl font-bold tracking-tight sm:text-3xl">Treasury & reconciliation</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">Manage cash, M-Pesa and bank accounts; reconcile imported statements and investigate differences.</p>
        </div>
        {selectedAccount && <div className="min-w-56"><Label htmlFor="treasury-active-account">Active account</Label><Select value={selectedAccountId} onValueChange={setSelectedAccountId}><SelectTrigger id="treasury-active-account" aria-label="Select active financial account"><SelectValue /></SelectTrigger><SelectContent>{accounts.map((account) => <SelectItem key={account.id} value={account.id}>{account.name} · {account.type.toUpperCase()}</SelectItem>)}</SelectContent></Select></div>}
      </header>

      {loading ? <Card><CardContent className="p-8 text-center text-sm text-muted-foreground">Loading financial accounts…</CardContent></Card> : null}

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {accounts.map((account) => <button key={account.id} type="button" aria-pressed={selectedAccountId === account.id} onClick={() => setSelectedAccountId(account.id)} className={`rounded-2xl border bg-card p-4 text-left transition-colors hover:border-primary/50 ${selectedAccountId === account.id ? "border-primary ring-1 ring-primary/20" : ""}`}>
          <div className="flex items-center justify-between"><span className="flex items-center gap-2 text-sm font-semibold">{account.type === "cash" ? <Wallet className="h-4 w-4"/> : account.type === "mpesa" ? <Banknote className="h-4 w-4"/> : <Landmark className="h-4 w-4"/>}{account.name}</span><Badge variant={account.isActive ? "secondary" : "outline"}>{account.isActive ? "Active" : "Inactive"}</Badge></div>
          <p className="mt-3 text-2xl font-bold tabular-nums">{money(account.currentBalance, currencySymbol)}</p><p className="mt-1 text-xs text-muted-foreground">{account.type.toUpperCase()} · mapped to {account.paymentMethod.toUpperCase()}</p>
        </button>)}
      </section>

      <Tabs defaultValue="ledger" className="space-y-4">
        <TabsList className="h-auto w-full flex-wrap justify-start"><TabsTrigger value="ledger">Accounts & cash drawer</TabsTrigger><TabsTrigger value="reconcile">Statement reconciliation {unmatchedCount > 0 ? `(${unmatchedCount})` : ""}</TabsTrigger><TabsTrigger value="audit">Audit trail</TabsTrigger></TabsList>
        <TabsContent value="ledger" className="space-y-4">
          <div className="grid gap-4 xl:grid-cols-2">
            <Card className="rounded-2xl"><CardHeader><CardTitle className="flex items-center gap-2 text-base"><Plus className="h-4 w-4"/>Create financial account</CardTitle><CardDescription>One active account per payment method keeps automatic postings unambiguous.</CardDescription></CardHeader><CardContent className="grid gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2"><Label htmlFor="treasury-account-name">Account name</Label><Input id="treasury-account-name" value={accountName} onChange={(event) => setAccountName(event.target.value)} placeholder="e.g. Main Till, M-Pesa Till, Bank account"/></div>
              <div><Label htmlFor="treasury-account-type">Account type</Label><Select value={accountType} onValueChange={(value: "cash" | "mpesa" | "bank") => setAccountType(value)}><SelectTrigger id="treasury-account-type" aria-label="Financial account type"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="cash">Cash drawer</SelectItem><SelectItem value="mpesa">M-Pesa</SelectItem><SelectItem value="bank">Bank</SelectItem></SelectContent></Select></div>
              {accountType === "bank" ? <div><Label htmlFor="treasury-payment-source">Map transactions from</Label><Select value={bankMethod} onValueChange={(value: "card" | "other") => setBankMethod(value)}><SelectTrigger id="treasury-payment-source" aria-label="Map payment method"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="card">Card / bank transfer</SelectItem><SelectItem value="other">Other</SelectItem></SelectContent></Select></div> : <div><Label htmlFor="treasury-payment-mapping">Payment mapping</Label><Input id="treasury-payment-mapping" disabled value={accountType === "cash" ? "Cash" : "M-Pesa"}/></div>}
              <div><Label htmlFor="treasury-opening-balance">Opening balance ({currencySymbol})</Label><Input id="treasury-opening-balance" type="number" min="0" step="0.01" value={openingBalance} onChange={(event) => setOpeningBalance(event.target.value)}/></div>
              <div><Label htmlFor="treasury-opening-date">Opening balance date</Label><Input id="treasury-opening-date" type="date" value={openingBalanceDate} onChange={(event) => setOpeningBalanceDate(event.target.value)}/></div>
              <div className="sm:col-span-2"><Button className="w-full sm:w-auto" disabled={saving || !accountName.trim()} onClick={() => void createAccount()}>Create account</Button></div>
            </CardContent></Card>

            <Card className="rounded-2xl"><CardHeader><CardTitle className="text-base">Manual account entry</CardTitle><CardDescription>Record bank fees, interest, cash adjustments, owner deposits or withdrawals.</CardDescription></CardHeader><CardContent className="grid gap-3 sm:grid-cols-2">
              <div><Label htmlFor="treasury-entry-direction">Direction</Label><Select value={entryDirection} onValueChange={(value: "in" | "out") => setEntryDirection(value)}><SelectTrigger id="treasury-entry-direction" aria-label="Account entry direction"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="in">Money in</SelectItem><SelectItem value="out">Money out</SelectItem></SelectContent></Select></div>
              <div><Label htmlFor="treasury-entry-category">Category</Label><Select value={entryType} onValueChange={setEntryType}><SelectTrigger id="treasury-entry-category" aria-label="Account entry category"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="bank-fee">Bank fee</SelectItem><SelectItem value="bank-interest">Bank interest</SelectItem><SelectItem value="cash-adjustment">Cash adjustment</SelectItem><SelectItem value="owner-injection">Owner injection</SelectItem><SelectItem value="owner-withdrawal">Owner withdrawal</SelectItem><SelectItem value="other">Other</SelectItem></SelectContent></Select></div>
              <div><Label htmlFor="treasury-entry-amount">Amount ({currencySymbol})</Label><Input id="treasury-entry-amount" type="number" min="0.01" step="0.01" value={entryAmount} onChange={(event) => setEntryAmount(event.target.value)}/></div>
              <div><Label htmlFor="treasury-entry-reference">Reference (optional)</Label><Input id="treasury-entry-reference" value={entryReference} onChange={(event) => setEntryReference(event.target.value)} placeholder="Receipt or transaction ref"/></div>
              <div className="sm:col-span-2"><Label htmlFor="treasury-entry-description">Description</Label><Input id="treasury-entry-description" value={entryDescription} onChange={(event) => setEntryDescription(event.target.value)} placeholder="Explain this account movement"/></div>
              <div className="sm:col-span-2"><Button className="w-full sm:w-auto" disabled={saving || !selectedAccount || !entryDescription.trim() || Number(entryAmount) <= 0} onClick={() => void addEntry()}>Record entry</Button></div>
            </CardContent></Card>
          </div>

          <Card className="rounded-2xl"><CardHeader><CardTitle className="text-base">Cash drawer session</CardTitle><CardDescription>The opening float must match the cashbook balance. During an open shift, cash movements are tagged to that session; a closing over/short variance is posted back to the ledger.</CardDescription></CardHeader><CardContent className="space-y-4">
            {!selectedAccount || selectedAccount.type !== "cash" ? <p className="text-sm text-muted-foreground">Select a cash drawer account to manage a shift.</p> : activeSession ? <div className="grid gap-3 rounded-xl border bg-muted/20 p-4 sm:grid-cols-3"><div><p className="text-xs text-muted-foreground">Opened</p><p className="mt-1 text-sm font-semibold">{dateTime(activeSession.openedAt)}</p></div><div><p className="text-xs text-muted-foreground">Opening float</p><p className="mt-1 text-lg font-bold">{money(activeSession.openingFloat, currencySymbol)}</p></div><div><Badge variant="secondary">Drawer open</Badge><p className="mt-1 text-xs text-muted-foreground">Close after counting physical cash.</p></div><div><Label htmlFor="treasury-closing-count">Counted closing cash ({currencySymbol})</Label><Input id="treasury-closing-count" type="number" min="0" step="0.01" value={closingCounted} onChange={(event) => setClosingCounted(event.target.value)}/></div><div className="sm:col-span-2"><Label htmlFor="treasury-closing-note">Closing note</Label><Input id="treasury-closing-note" value={cashNote} onChange={(event) => setCashNote(event.target.value)} placeholder="Explain any cash difference"/></div><div className="sm:col-span-3"><Button disabled={saving || closingCounted === ""} onClick={() => void closeSession()}>Close drawer & calculate variance</Button></div></div> : <div className="grid gap-3 sm:grid-cols-3"><div><Label htmlFor="treasury-opening-float">Opening float ({currencySymbol})</Label><Input id="treasury-opening-float" type="number" min="0" step="0.01" value={openingFloat} onChange={(event) => setOpeningFloat(event.target.value)} placeholder="0.00"/></div><div className="sm:col-span-2"><Label htmlFor="treasury-opening-note">Opening note</Label><Input id="treasury-opening-note" value={cashNote} onChange={(event) => setCashNote(event.target.value)} placeholder="Opening shift note (optional)"/></div><div className="sm:col-span-3"><Button disabled={saving || openingFloat === ""} onClick={() => void openSession()}>Open cash drawer</Button></div></div>}
            {sessions.filter((session) => session.accountId === selectedAccountId && session.status === "closed").slice(0, 8).map((session) => <div key={session.id} className="flex flex-wrap items-center justify-between gap-3 border-t pt-3 text-sm"><div><p className="font-medium">Closed · {dateTime(session.closedAt)}</p><p className="text-xs text-muted-foreground">Expected {money(Number(session.expectedClosing), currencySymbol)} · Counted {money(Number(session.closingCounted), currencySymbol)}</p></div><Badge variant={Number(session.variance) === 0 ? "secondary" : "destructive"}>Variance {money(Number(session.variance), currencySymbol)}</Badge></div>)}
          </CardContent></Card>

          <Card className="rounded-2xl"><CardHeader><CardTitle className="text-base">Account ledger · {selectedAccount?.name ?? "Select an account"}</CardTitle><CardDescription>Append-only cashbook entries. Corrections are recorded as new reversals or adjustments, never by deleting history.</CardDescription></CardHeader><CardContent className="space-y-4">
            <DataListToolbar value={entryQuery} onChange={(value) => { setEntryQuery(value); entryPagination.resetPage(); }} placeholder="Search description, type or reference…" resultCount={filteredEntries.length} resultLabel="entries" />
            <div className="hidden overflow-x-auto rounded-xl border md:block"><Table><TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Description</TableHead><TableHead>Category</TableHead><TableHead className="text-right">Money in</TableHead><TableHead className="text-right">Money out</TableHead><TableHead>Reconciliation</TableHead></TableRow></TableHeader><TableBody>{entryPagination.pageItems.map((entry) => <TableRow key={entry.id}><TableCell className="whitespace-nowrap text-sm">{dateTime(entry.createdAt)}</TableCell><TableCell className="min-w-48"><p className="font-medium">{entry.description}</p><p className="text-xs text-muted-foreground">{entry.sourceType} · {entry.sourceId.slice(0, 14)}</p></TableCell><TableCell className="text-sm capitalize">{entry.entryType.replaceAll("-", " ")}</TableCell><TableCell className="text-right tabular-nums">{entry.direction === "in" ? money(entry.amount, currencySymbol) : "—"}</TableCell><TableCell className="text-right tabular-nums">{entry.direction === "out" ? money(entry.amount, currencySymbol) : "—"}</TableCell><TableCell>{entry.reconciled ? <Badge variant="secondary">Matched</Badge> : <Badge variant="outline">Unreconciled</Badge>}</TableCell></TableRow>)}{!entryPagination.pageItems.length && <TableRow><TableCell colSpan={6} className="py-8 text-center text-muted-foreground">{entries.length ? "No entries match this search." : "No ledger entries for this account yet."}</TableCell></TableRow>}</TableBody></Table></div>
            <div className="grid gap-2 md:hidden">{entryPagination.pageItems.map((entry) => <article key={entry.id} className="rounded-xl border p-3"><div className="flex justify-between gap-3"><div className="min-w-0"><p className="break-words font-semibold">{entry.description}</p><p className="text-xs text-muted-foreground">{dateTime(entry.createdAt)} · {entry.entryType.replaceAll("-", " ")}</p></div><Badge variant={entry.reconciled ? "secondary" : "outline"}>{entry.reconciled ? "Matched" : "Open"}</Badge></div><div className="mt-2 flex justify-between gap-3 text-sm"><span className="text-muted-foreground">{entry.direction === "in" ? "Money in" : "Money out"}</span><span className="font-semibold tabular-nums">{money(entry.amount, currencySymbol)}</span></div></article>)}{!entryPagination.pageItems.length && <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">No entries to display.</p>}</div>
            <DataListPagination {...entryPagination} onPageChange={entryPagination.setPage} onPageSizeChange={entryPagination.setPageSize} label="account entries" />
          </CardContent></Card>
        </TabsContent>

        <TabsContent value="reconcile" className="space-y-4">
          <Card className="rounded-2xl"><CardHeader><CardTitle className="flex items-center gap-2 text-base"><FileSpreadsheet className="h-4 w-4"/>Import bank or M-Pesa statement</CardTitle><CardDescription>CSV columns: Date, Description, Amount. Optional columns: Direction (debit/credit) and Reference. Enter opening and closing balances. After matching every line, finalize to compare the statement closing balance with the cashbook balance at the statement period end.</CardDescription></CardHeader><CardContent className="space-y-3">
            <div className="space-y-2"><Label htmlFor="treasury-statement-file">Statement CSV file (optional)</Label><Input id="treasury-statement-file" type="file" accept=".csv,text/csv" onChange={onFile} className="h-auto py-2"/></div>
            <div className="grid gap-3 sm:grid-cols-2"><div><Label htmlFor="treasury-statement-opening">Statement opening balance ({currencySymbol})</Label><Input id="treasury-statement-opening" type="number" min="0" step="0.01" value={statementOpeningBalance} onChange={(event) => setStatementOpeningBalance(event.target.value)}/></div><div><Label htmlFor="treasury-statement-closing">Statement closing balance ({currencySymbol})</Label><Input id="treasury-statement-closing" type="number" min="0" step="0.01" value={statementClosingBalance} onChange={(event) => setStatementClosingBalance(event.target.value)}/></div></div>
            <Label htmlFor="treasury-statement-csv">Paste statement CSV data</Label><Textarea id="treasury-statement-csv" value={csvText} onChange={(event) => setCsvText(event.target.value)} rows={6} placeholder={'Date,Description,Amount,Direction,Reference\n2026-12-27,Customer payment,1500,credit,MP12345\n2026-12-27,Bank fee,-35,debit,FEE123'}/>
            <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-xs text-muted-foreground">Maximum 300 rows per import. Record missing movements, match existing entries, then run the book-balance reconciliation.</p><Button disabled={saving || !selectedAccount || !csvText.trim() || statementOpeningBalance === "" || statementClosingBalance === ""} onClick={() => void importStatement()}><FileSpreadsheet className="mr-2 h-4 w-4"/>Import statement</Button></div>
          </CardContent></Card>

          {statementImports.filter((item) => item.accountId === selectedAccountId).slice(0, 5).length > 0 && <Card className="rounded-2xl"><CardHeader><CardTitle className="text-base">Recent statement imports</CardTitle><CardDescription>Opening balance plus imported credits/debits is compared with the statement's reported closing balance.</CardDescription></CardHeader><CardContent className="space-y-3">{statementImports.filter((item) => item.accountId === selectedAccountId).slice(0, 5).map((item) => {
            const importLines = accountLines.filter((line) => line.importId === item.id);
            const importUnmatched = importLines.filter((line) => line.status === "unmatched").length;
            const loadedAll = importLines.length === item.lineCount;
            return <div key={item.id} className="space-y-2 border-b pb-3 last:border-0">
              <div className="flex flex-wrap items-center justify-between gap-3"><div><p className="font-medium">{item.lineCount} lines · {dateTime(item.importedAt)}</p><p className="text-xs text-muted-foreground">Calculated statement close {money(item.calculatedClosingBalance, currencySymbol)} · Reported close {money(item.statementClosingBalance, currencySymbol)}</p></div><Badge variant={Math.abs(item.closingVariance) <= 0.01 ? "secondary" : "destructive"}>CSV arithmetic {money(item.closingVariance, currencySymbol)}</Badge></div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>Cashbook close: {item.bookClosingBalance === undefined ? "Not calculated" : money(item.bookClosingBalance, currencySymbol)}</span>{item.reconciliationVariance !== undefined && <span>· Book difference: {money(item.reconciliationVariance, currencySymbol)}</span>}<Badge variant={item.reconciliationStatus === "reconciled" ? "secondary" : item.reconciliationStatus === "review" ? "destructive" : "outline"}>{item.reconciliationStatus ?? "pending"}</Badge></div>
              {!item.finalizedAt && <Button size="sm" variant="outline" disabled={saving || !loadedAll || importUnmatched > 0} onClick={() => void finalizeReconciliation(item)}>{!loadedAll ? "Loading statement lines…" : importUnmatched > 0 ? `${importUnmatched} unmatched line(s) remain` : "Calculate book reconciliation"}</Button>}
              {item.excludedLineCount ? <p className="text-xs text-amber-600">{item.excludedLineCount} excluded line(s) require review. Exclusions prevent a clean reconciliation.</p> : null}
            </div>;
          })}</CardContent></Card>}
          <div className="grid gap-3 sm:grid-cols-3"><MetricCard label="Imported lines" value={String(accountLines.length)} note="For the selected account"/><MetricCard label="Matched" value={String(matchedCount)} note="Linked to a recorded transaction"/><MetricCard label="Unmatched" value={String(unmatchedCount)} note="Requires review or explanation"/></div>

          <Card className="rounded-2xl"><CardHeader><CardTitle className="text-base">Statement lines</CardTitle><CardDescription>Match an imported line to a saved transaction. For operating expenses, create the expense with its payment method first, then match it here. Use a manual missing-movement adjustment for bank fees, interest or other entries that are not already recorded elsewhere.</CardDescription></CardHeader><CardContent className="space-y-4">
            <DataListToolbar value={statementQuery} onChange={(value) => { setStatementQuery(value); statementPagination.resetPage(); }} placeholder="Search statement description or reference…" resultCount={filteredStatementLines.length} resultLabel="statement lines" filters={<Select value={statementStatus} onValueChange={(value) => { setStatementStatus(value); statementPagination.resetPage(); }}><SelectTrigger className="h-11 w-full sm:w-44" aria-label="Filter statement line status"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All statuses</SelectItem><SelectItem value="unmatched">Unmatched</SelectItem><SelectItem value="matched">Matched</SelectItem><SelectItem value="excluded">Excluded</SelectItem></SelectContent></Select>} />
            <div className="space-y-3">{statementPagination.pageItems.map((line) => {
              const options = candidatesFor(line);
              const selectedCandidateKey = selectedStatementCandidate[line.id] ?? "";
              return <div key={line.id} className="rounded-xl border p-3 sm:p-4">
                <div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0"><p className="font-semibold">{line.description}</p><p className="mt-1 text-xs text-muted-foreground">{dateTime(line.postedAt)} {line.externalReference ? `· Ref ${line.externalReference}` : ""}</p></div><div className="text-right"><p className={`font-semibold tabular-nums ${line.direction === "in" ? "text-emerald-600" : "text-rose-600"}`}>{line.direction === "in" ? "+" : "−"}{money(line.amount, currencySymbol)}</p><Badge variant={line.status === "matched" ? "secondary" : line.status === "excluded" ? "outline" : "destructive"}>{line.status}</Badge></div></div>
                {line.status === "unmatched" && <div className="mt-3 grid gap-2 lg:grid-cols-[minmax(0,1fr)_auto]">
                  <div className="space-y-2"><Select value={selectedCandidateKey} onValueChange={(value) => setSelectedStatementCandidate((current) => ({ ...current, [line.id]: value }))}><SelectTrigger><SelectValue placeholder={options.length ? `Choose a matching transaction (${options.length})` : "No matching transactions found"}/></SelectTrigger><SelectContent>{options.map((option) => <SelectItem key={option.key} value={option.key}>{option.label} · {money(option.amount, currencySymbol)} · {dateTime(option.createdAt)}</SelectItem>)}</SelectContent></Select><Input value={adjustmentReasons[line.id] ?? ""} onChange={(event) => setAdjustmentReasons((current) => ({ ...current, [line.id]: event.target.value }))} placeholder="Reason for adjustment or exclusion"/></div>
                  <div className="flex flex-wrap gap-2 lg:flex-col"><Button size="sm" disabled={saving || !selectedCandidateKey} onClick={() => void matchLine(line)}>Match transaction</Button><Button size="sm" variant="outline" disabled={saving || !adjustmentReasons[line.id]?.trim()} onClick={() => void recordAdjustment(line)}>Record missing movement</Button><Button size="sm" variant="ghost" disabled={saving || !adjustmentReasons[line.id]?.trim()} onClick={() => void excludeLine(line)}>Exclude</Button></div>
                </div>}
                {line.status === "matched" && <p className="mt-2 text-xs text-muted-foreground">Matched to {line.matchedSourceType} · {line.matchedSourceId}</p>}
                {line.status === "excluded" && <p className="mt-2 text-xs text-muted-foreground">Excluded: {line.exclusionReason}</p>}
              </div>;
            })}{!statementPagination.pageItems.length && <p className="py-8 text-center text-sm text-muted-foreground">{accountLines.length ? "No statement lines match these filters." : "No statement lines imported for this account yet."}</p>}</div>
            <DataListPagination {...statementPagination} onPageChange={statementPagination.setPage} onPageSizeChange={statementPagination.setPageSize} label="statement lines" />
          </CardContent></Card>
        </TabsContent>

        <TabsContent value="audit">
          <Card className="rounded-2xl"><CardHeader><CardTitle className="text-base">Immutable audit history</CardTitle><CardDescription>The latest 100 trusted business operations. Audit events are append-only and cannot be edited or deleted by the browser.</CardDescription></CardHeader><CardContent className="space-y-4"><DataListToolbar value={auditQuery} onChange={(value) => { setAuditQuery(value); auditPagination.resetPage(); }} placeholder="Search action, entity or audit details…" resultCount={filteredAuditEvents.length} resultLabel="audit events"/><div className="space-y-3">{auditPagination.pageItems.map((event) => <div key={event.id} className="flex flex-col gap-2 border-b pb-3 last:border-0 sm:flex-row sm:items-start sm:justify-between"><div className="min-w-0"><p className="break-words font-medium">{event.action.replaceAll(".", " · ").replaceAll("-", " ")}</p><p className="break-all text-xs text-muted-foreground">{event.entityType} · {event.entityId}</p>{event.summary && <p className="mt-1 break-words text-xs text-muted-foreground">{Object.entries(event.summary).map(([key, value]) => `${key}: ${String(value)}`).join(" · ")}</p>}</div><p className="shrink-0 text-xs text-muted-foreground">{dateTime(event.occurredAt)}</p></div>)}{!auditPagination.pageItems.length && <p className="py-8 text-center text-sm text-muted-foreground">{auditEvents.length ? "No audit events match your search." : "No audit events found."}</p>}</div><DataListPagination {...auditPagination} onPageChange={auditPagination.setPage} onPageSizeChange={auditPagination.setPageSize} label="audit events"/></CardContent></Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function MetricCard({ label, value, note }: { label: string; value: string; note: string }) {
  return <Card className="rounded-2xl"><CardContent className="p-4"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-2xl font-bold tabular-nums">{value}</p><p className="mt-1 text-xs text-muted-foreground">{note}</p></CardContent></Card>;
}
