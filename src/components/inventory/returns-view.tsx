"use client";

import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { collection, onSnapshot, query, orderBy, limit, where } from "firebase/firestore";
import { FileCheck2, RotateCcw } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useInventory } from "@/context/inventory-context";
import { db } from "@/lib/firebase";
import { callTrustedTransaction } from "@/lib/trusted-transactions";
import { estimateReturnAmount } from "@/lib/return-value.mjs";
import { useToast } from "@/hooks/use-toast";
import type { PaymentMethod, PurchaseReturn, SalesReturn } from "@/types";
import { DataListPagination, DataListToolbar } from "@/components/inventory/data-list-controls";
import { usePaginatedList } from "@/hooks/use-paginated-list";

const formatMoney = (value: number, symbol: string) => `${symbol}${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const formatDate = (value?: string) => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString() : "—";
const createId = (prefix: string) => `${prefix}-${crypto.randomUUID().replaceAll("-", "")}`;

type ReturnMode = "sales" | "purchases";

export default function ReturnsView() {
  const { business, sales, purchases, currencySymbol } = useInventory();
  const { toast } = useToast();
  const [historySales, setHistorySales] = useState<SalesReturn[]>([]);
  const [historyPurchases, setHistoryPurchases] = useState<PurchaseReturn[]>([]);
  const [selectedInvoiceReturns, setSelectedInvoiceReturns] = useState<Array<SalesReturn | PurchaseReturn>>([]);
  const [selectedInvoiceReturnsLoaded, setSelectedInvoiceReturnsLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<ReturnMode>("sales");
  const [saleId, setSaleId] = useState("none");
  const [purchaseId, setPurchaseId] = useState("none");
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [refundAmount, setRefundAmount] = useState("");
  const [refundMethod, setRefundMethod] = useState<PaymentMethod | "credit-note">("credit-note");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [reversalReasons, setReversalReasons] = useState<Record<string, string>>({});
  const selectedInvoiceId = mode === "sales" ? saleId : purchaseId;

  useEffect(() => {
    if (!db || !business.id) { setLoading(false); return; }
    setLoading(true);
    const root = `businesses/${business.id}`;
    const unsubSales = onSnapshot(query(collection(db, root, "salesReturns"), orderBy("createdAt", "desc"), limit(200)), (snapshot) => {
      setHistorySales(snapshot.docs.map((item) => ({ ...item.data(), id: item.id } as SalesReturn)));
      setLoading(false);
    }, (error) => { setLoading(false); toast({ variant: "destructive", title: "Sales returns could not load", description: error.message }); });
    const unsubPurchases = onSnapshot(query(collection(db, root, "purchaseReturns"), orderBy("createdAt", "desc"), limit(200)), (snapshot) => setHistoryPurchases(snapshot.docs.map((item) => ({ ...item.data(), id: item.id } as PurchaseReturn))), (error) => toast({ variant: "destructive", title: "Purchase returns could not load", description: error.message }));
    return () => { unsubSales(); unsubPurchases(); };
  }, [business.id, toast]);

  useEffect(() => {
    if (!db || !business.id || !selectedInvoiceId || selectedInvoiceId === "none") {
      setSelectedInvoiceReturns([]);
      setSelectedInvoiceReturnsLoaded(true);
      return;
    }
    setSelectedInvoiceReturnsLoaded(false);
    const field = mode === "sales" ? "saleId" : "purchaseId";
    const collectionName = mode === "sales" ? "salesReturns" : "purchaseReturns";
    return onSnapshot(
      query(collection(db, "businesses", business.id, collectionName), where(field, "==", selectedInvoiceId)),
      (snapshot) => {
        setSelectedInvoiceReturns(snapshot.docs.map((item) => ({ ...item.data(), id: item.id } as SalesReturn | PurchaseReturn)));
        setSelectedInvoiceReturnsLoaded(true);
      },
      (error) => {
        setSelectedInvoiceReturnsLoaded(true);
        toast({ variant: "destructive", title: "Previous returns could not load", description: error.message });
      },
    );
  }, [business.id, mode, selectedInvoiceId, toast]);

  const sale = sales.find((item) => item.id === saleId);
  const purchase = purchases.find((item) => item.id === purchaseId);
  const selectedInvoice = mode === "sales" ? sale : purchase;
  const priorForInvoice = useMemo(() => selectedInvoiceReturns.filter((item) =>
    mode === "sales" ? (item as SalesReturn).saleId === selectedInvoice?.id : (item as PurchaseReturn).purchaseId === selectedInvoice?.id,
  ), [selectedInvoiceReturns, mode, selectedInvoice?.id]);
  const returnedByProduct = useMemo(() => {
    const result = new Map<string, number>();
    for (const record of priorForInvoice) for (const item of record.items) result.set(item.productId, (result.get(item.productId) ?? 0) + Number(item.quantity));
    return result;
  }, [priorForInvoice]);

  const requestedItems = useMemo(() => Object.entries(quantities)
    .map(([productId, value]) => ({ productId, quantity: Number(value) }))
    .filter((item) => Number.isFinite(item.quantity) && item.quantity > 0), [quantities]);
  const previousInvoiceReturnItems = priorForInvoice.flatMap((record) => record.items.map((item) => ({ productId: item.productId, quantity: item.quantity })));
  const estimatedAmount = selectedInvoice ? estimateReturnAmount(selectedInvoice, requestedItems, previousInvoiceReturnItems) : 0;

  const selectInvoice = (nextMode: ReturnMode, id: string) => {
    if (nextMode === "sales") setSaleId(id); else setPurchaseId(id);
    setQuantities({}); setRefundAmount(""); setReason(""); setRefundMethod("credit-note"); setSelectedInvoiceReturnsLoaded(false);
  };

  const saveReturn = async () => {
    if (!selectedInvoice || !selectedInvoiceReturnsLoaded || !requestedItems.length || !reason.trim() || saving) return;
    const cashRefund = Number(refundAmount || 0);
    if (!Number.isFinite(cashRefund) || cashRefund < 0) { toast({ variant: "destructive", title: "Invalid refund amount", description: "Enter a non-negative refund amount." }); return; }
    setSaving(true);
    try {
      const payload = {
        id: createId(mode === "sales" ? "sales-return" : "purchase-return"),
        ...(mode === "sales" ? { saleId: selectedInvoice.id } : { purchaseId: selectedInvoice.id }),
        items: requestedItems,
        refundAmount: cashRefund,
        refundMethod: cashRefund > 0 ? refundMethod : "credit-note",
        reason: reason.trim(),
        expectedCurrency: business.currency,
      };
      const result = await callTrustedTransaction<{ returnAmount: number; refundAmount: number; creditNoteAmount: number }>(mode === "sales" ? "recordSalesReturn" : "recordPurchaseReturn", payload);
      toast({ title: mode === "sales" ? "Sales return recorded" : "Purchase return recorded", description: `Return ${formatMoney(result.returnAmount, currencySymbol)} · Refund ${formatMoney(result.refundAmount, currencySymbol)} · Credit note ${formatMoney(result.creditNoteAmount, currencySymbol)}.` });
      setQuantities({}); setRefundAmount(""); setReason("");
    } catch (error) {
      toast({ variant: "destructive", title: "Return was not recorded", description: error instanceof Error ? error.message : "Review the quantities and settlement." });
    } finally { setSaving(false); }
  };

  const fullyReturned = (invoiceId: string, invoiceItems: Array<{ productId: string; quantity: number }>, records: Array<SalesReturn | PurchaseReturn>, type: ReturnMode) => {
    const totals = new Map<string, number>();
    for (const record of records) {
      const referenceId = type === "sales" ? (record as SalesReturn).saleId : (record as PurchaseReturn).purchaseId;
      if (referenceId !== invoiceId) continue;
      for (const item of record.items) totals.set(item.productId, (totals.get(item.productId) ?? 0) + item.quantity);
    }
    return invoiceItems.every((item) => (totals.get(item.productId) ?? 0) + 0.0000001 >= Number(item.quantity));
  };

  const reverse = async (type: ReturnMode, invoiceId: string) => {
    const reversalReason = reversalReasons[invoiceId]?.trim();
    if (!reversalReason) { toast({ variant: "destructive", title: "Reversal reason required", description: "Explain why this invoice is being fully reversed." }); return; }
    setSaving(true);
    try {
      await callTrustedTransaction("reverseInvoice", { invoiceType: type === "sales" ? "sale" : "purchase", invoiceId, reason: reversalReason, expectedCurrency: business.currency });
      toast({ title: "Invoice marked as reversed", description: "The original invoice and its return history remain preserved." });
    } catch (error) { toast({ variant: "destructive", title: "Invoice could not be reversed", description: error instanceof Error ? error.message : "Return all remaining items first." }); }
    finally { setSaving(false); }
  };

  return (
    <div className="space-y-6">
      <header>
        <p className="text-xs font-semibold uppercase tracking-[.16em] text-primary">Controlled corrections</p>
        <h2 className="mt-1 text-2xl font-bold tracking-tight sm:text-3xl">Returns, refunds & credit notes</h2>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">Record returned goods, calculate invoice-adjusted values on the server, settle refunds or credit notes, and preserve the original transaction history.</p>
      </header>

      <div className="grid gap-3 sm:grid-cols-3">
        <SummaryCard title="Sales returns" value={String(historySales.length)} detail="Customer return records"/>
        <SummaryCard title="Purchase returns" value={String(historyPurchases.length)} detail="Supplier return records"/>
        <SummaryCard title="Credit notes" value={formatMoney([...historySales, ...historyPurchases].reduce((sum, item) => sum + Number(item.creditNoteAmount || 0), 0), currencySymbol)} detail="Credit notes issued"/>
      </div>

      <Tabs defaultValue="sales" onValueChange={(value) => {
        if (value !== "sales" && value !== "purchases") return;
        setMode(value);
        setQuantities({}); setRefundAmount(""); setReason(""); setSelectedInvoiceReturnsLoaded(false);
      }} className="space-y-4">
        <TabsList><TabsTrigger value="sales">Customer sales returns</TabsTrigger><TabsTrigger value="purchases">Supplier purchase returns</TabsTrigger><TabsTrigger value="history">Return history</TabsTrigger></TabsList>
        <TabsContent value="sales" className="space-y-4">
          <ReturnForm mode="sales" invoices={sales} selectedId={saleId} selectInvoice={(id) => selectInvoice("sales", id)} selectedInvoice={sale} quantities={quantities} setQuantities={setQuantities} returnedByProduct={returnedByProduct} estimatedAmount={estimatedAmount} currencySymbol={currencySymbol} refundAmount={refundAmount} setRefundAmount={setRefundAmount} refundMethod={refundMethod} setRefundMethod={setRefundMethod} reason={reason} setReason={setReason} saving={saving || !selectedInvoiceReturnsLoaded} saveReturn={() => void saveReturn()} />
          {sale && selectedInvoiceReturnsLoaded && !sale.reversedAt && fullyReturned(sale.id, sale.items, selectedInvoiceReturns, "sales") && <ReversePanel invoiceId={sale.id} reason={reversalReasons[sale.id] ?? ""} onReason={(value) => setReversalReasons((current) => ({ ...current, [sale.id]: value }))} onReverse={() => void reverse("sales", sale.id)} saving={saving}/>}
        </TabsContent>
        <TabsContent value="purchases" className="space-y-4">
          <ReturnForm mode="purchases" invoices={purchases} selectedId={purchaseId} selectInvoice={(id) => selectInvoice("purchases", id)} selectedInvoice={purchase} quantities={quantities} setQuantities={setQuantities} returnedByProduct={returnedByProduct} estimatedAmount={estimatedAmount} currencySymbol={currencySymbol} refundAmount={refundAmount} setRefundAmount={setRefundAmount} refundMethod={refundMethod} setRefundMethod={setRefundMethod} reason={reason} setReason={setReason} saving={saving || !selectedInvoiceReturnsLoaded} saveReturn={() => void saveReturn()} />
          {purchase && selectedInvoiceReturnsLoaded && !purchase.reversedAt && fullyReturned(purchase.id, purchase.items, selectedInvoiceReturns, "purchases") && <ReversePanel invoiceId={purchase.id} reason={reversalReasons[purchase.id] ?? ""} onReason={(value) => setReversalReasons((current) => ({ ...current, [purchase.id]: value }))} onReverse={() => void reverse("purchases", purchase.id)} saving={saving}/>}
        </TabsContent>
        <TabsContent value="history"><ReturnHistory sales={historySales} purchases={historyPurchases} currencySymbol={currencySymbol} loading={loading}/></TabsContent>
      </Tabs>
    </div>
  );
}

function ReturnForm({ mode, invoices, selectedId, selectInvoice, selectedInvoice, quantities, setQuantities, returnedByProduct, estimatedAmount, currencySymbol, refundAmount, setRefundAmount, refundMethod, setRefundMethod, reason, setReason, saving, saveReturn }: {
  mode: ReturnMode; invoices: Array<{ id: string; invoiceNumber: string; createdAt: string; total: number; items: Array<{ productId: string; productName: string; quantity: number; unitPrice?: number; unitCost?: number; total: number }> ; reversedAt?: string }>;
  selectedId: string; selectInvoice: (id: string) => void; selectedInvoice?: (typeof invoices)[number]; quantities: Record<string, string>; setQuantities: (next: Record<string, string> | ((current: Record<string, string>) => Record<string, string>)) => void; returnedByProduct: Map<string, number>; estimatedAmount: number; currencySymbol: string; refundAmount: string; setRefundAmount: (value: string) => void; refundMethod: PaymentMethod | "credit-note"; setRefundMethod: (value: PaymentMethod | "credit-note") => void; reason: string; setReason: (value: string) => void; saving: boolean; saveReturn: () => void;
}) {
  return <Card className="rounded-2xl"><CardHeader><CardTitle className="text-base">{mode === "sales" ? "Record customer return" : "Record supplier return"}</CardTitle><CardDescription>{mode === "sales" ? "Returned goods are restored to stock at the historical sale cost; the return value reflects the original discount and tax." : "Returned goods are removed from available stock; supplier refund or payable credit is recorded."}</CardDescription></CardHeader><CardContent className="space-y-4">
    <div className="grid gap-3 sm:grid-cols-2"><div><Label htmlFor={`${mode}-return-invoice`}>Original invoice</Label><Select value={selectedId} onValueChange={selectInvoice}><SelectTrigger id={`${mode}-return-invoice`} aria-label="Select original invoice"><SelectValue placeholder="Choose invoice"/></SelectTrigger><SelectContent><SelectItem value="none">Choose invoice…</SelectItem>{invoices.filter((item) => !item.reversedAt).map((item) => <SelectItem key={item.id} value={item.id}>{item.invoiceNumber} · {formatMoney(item.total, currencySymbol)}</SelectItem>)}</SelectContent></Select></div>{selectedInvoice && <div className="rounded-lg border bg-muted/20 p-3"><p className="text-xs text-muted-foreground">Invoice date · total</p><p className="mt-1 text-sm font-semibold">{new Date(selectedInvoice.createdAt).toLocaleDateString()} · {formatMoney(selectedInvoice.total, currencySymbol)}</p></div>}</div>
    {selectedInvoice && <>
      <div className="overflow-x-auto rounded-xl border"><Table><TableHeader><TableRow><TableHead>Product</TableHead><TableHead>Sold / received</TableHead><TableHead>Already returned</TableHead><TableHead>Return now</TableHead></TableRow></TableHeader><TableBody>{selectedInvoice.items.map((item) => {
        const already = returnedByProduct.get(item.productId) ?? 0;
        const remaining = Math.max(0, Number(item.quantity) - already);
        return <TableRow key={item.productId}><TableCell className="min-w-36"><p className="font-medium">{item.productName}</p><p className="text-xs text-muted-foreground">{formatMoney(Number(item.unitPrice ?? item.unitCost ?? 0), currencySymbol)} / unit</p></TableCell><TableCell className="tabular-nums">{item.quantity}</TableCell><TableCell className="tabular-nums">{already}</TableCell><TableCell><Input aria-label={`Return quantity for ${item.productName}`} type="number" min="0" max={remaining} step="0.001" value={quantities[item.productId] ?? "0"} disabled={remaining <= 0} onChange={(event) => setQuantities((current) => ({ ...current, [item.productId]: event.target.value }))} className="w-28"/><p className="mt-1 text-[11px] text-muted-foreground">Remaining {remaining}</p></TableCell></TableRow>;
      })}</TableBody></Table></div>
      <div className="grid gap-3 rounded-xl border bg-muted/20 p-4 sm:grid-cols-3"><div><p className="text-xs text-muted-foreground">Estimated return value</p><p className="mt-1 text-xl font-bold">{formatMoney(estimatedAmount, currencySymbol)}</p><p className="text-[11px] text-muted-foreground">Server recalculates final amount.</p></div><div><Label htmlFor="return-cash-refund">Cash refund ({currencySymbol})</Label><Input id="return-cash-refund" aria-label="Cash refund amount" type="number" min="0" step="0.01" value={refundAmount} onChange={(event) => setRefundAmount(event.target.value)} placeholder="0.00"/><p className="mt-1 text-[11px] text-muted-foreground">Remainder becomes a credit note.</p></div><div><Label htmlFor="return-refund-method">Refund method</Label><Select value={refundMethod} onValueChange={(value: PaymentMethod | "credit-note") => setRefundMethod(value)}><SelectTrigger id="return-refund-method" aria-label="Refund method"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="credit-note">Credit note only</SelectItem><SelectItem value="cash">Cash</SelectItem><SelectItem value="mpesa">M-Pesa</SelectItem><SelectItem value="card">Card / bank</SelectItem><SelectItem value="other">Other</SelectItem></SelectContent></Select></div></div>
      <div><Label htmlFor="return-reason">Reason for return</Label><Textarea id="return-reason" aria-label="Reason for return" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Describe the reason and condition of the returned goods…" rows={3}/></div>
      {selectedInvoice.reversedAt && <Badge variant="destructive">Invoice already reversed</Badge>}
      <Button disabled={saving || !requestedHasQuantity(quantities) || !reason.trim() || estimatedAmount <= 0 || Boolean(selectedInvoice.reversedAt)} onClick={saveReturn} className="w-full sm:w-auto"><RotateCcw className="mr-2 h-4 w-4"/>Record {mode === "sales" ? "sales" : "purchase"} return</Button>
    </>}
  </CardContent></Card>;
}

function requestedHasQuantity(value: Record<string, string>) { return Object.values(value).some((item) => Number(item) > 0 && Number.isFinite(Number(item))); }

function ReversePanel({ invoiceId, reason, onReason, onReverse, saving }: { invoiceId: string; reason: string; onReason: (value: string) => void; onReverse: () => void; saving: boolean }) {
  return <Card className="rounded-2xl border-amber-500/30"><CardHeader><CardTitle className="flex items-center gap-2 text-base"><FileCheck2 className="h-4 w-4"/>All quantities returned</CardTitle><CardDescription>All original invoice quantities have been returned. You may now mark the invoice as reversed. The original record will remain in history.</CardDescription></CardHeader><CardContent className="grid gap-3 sm:grid-cols-[1fr_auto]"><div className="space-y-2"><Label htmlFor="invoice-reversal-reason">Reason for reversal</Label><Input id="invoice-reversal-reason" value={reason} onChange={(event) => onReason(event.target.value)} placeholder="Reason for full invoice reversal"/></div><Button variant="outline" disabled={saving || !reason.trim()} onClick={onReverse}>Reverse invoice</Button></CardContent></Card>;
}

function ReturnHistory({ sales, purchases, currencySymbol, loading }: { sales: SalesReturn[]; purchases: PurchaseReturn[]; currencySymbol: string; loading: boolean }) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState("all");
  const deferredQuery = useDeferredValue(query);
  const records = useMemo(() => [...sales.map((item) => ({ ...item, kind: "Customer return", invoice: item.invoiceNumber })), ...purchases.map((item) => ({ ...item, kind: "Supplier return", invoice: item.invoiceNumber }))].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [sales, purchases]);
  const filteredRecords = useMemo(() => {
    const needle = deferredQuery.trim().toLocaleLowerCase();
    return records.filter((record) => (kindFilter === "all" || record.kind === kindFilter)
      && (!needle || `${record.invoice} ${record.kind} ${record.reason} ${record.id}`.toLocaleLowerCase().includes(needle)));
  }, [records, deferredQuery, kindFilter]);
  const pagination = usePaginatedList(filteredRecords, 10);
  return <Card className="rounded-2xl"><CardHeader><CardTitle className="text-base">Returns & credit notes history</CardTitle><CardDescription>Original invoices, return values, refunds, credit notes and reasons remain preserved.</CardDescription></CardHeader><CardContent className="space-y-4">
    <DataListToolbar value={query} onChange={(value) => { setQuery(value); pagination.resetPage(); }} placeholder="Search invoice, return reason or reference…" resultCount={filteredRecords.length} resultLabel="returns"
      filters={<Select value={kindFilter} onValueChange={(value) => { setKindFilter(value); pagination.resetPage(); }}><SelectTrigger aria-label="Filter return type" className="h-11 w-full sm:w-48"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All return types</SelectItem><SelectItem value="Customer return">Customer returns</SelectItem><SelectItem value="Supplier return">Supplier returns</SelectItem></SelectContent></Select>} />
    <div className="hidden overflow-x-auto rounded-xl border md:block"><Table><TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Type / invoice</TableHead><TableHead>Reason</TableHead><TableHead className="text-right">Return value</TableHead><TableHead className="text-right">Refund</TableHead><TableHead className="text-right">Credit note</TableHead></TableRow></TableHeader><TableBody>{pagination.pageItems.map((record) => <TableRow key={record.id}><TableCell className="whitespace-nowrap text-sm">{formatDate(record.createdAt)}</TableCell><TableCell><p className="font-medium">{record.kind}</p><p className="text-xs text-muted-foreground">{record.invoice}</p></TableCell><TableCell className="min-w-40 text-sm">{record.reason}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(record.returnAmount, currencySymbol)}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(record.refundAmount, currencySymbol)}</TableCell><TableCell className="text-right tabular-nums">{formatMoney(record.creditNoteAmount, currencySymbol)}</TableCell></TableRow>)}{!pagination.pageItems.length && <TableRow><TableCell colSpan={6} className="py-8 text-center text-muted-foreground">{loading ? "Loading returns…" : records.length ? "No returns match these filters." : "No returns have been recorded."}</TableCell></TableRow>}</TableBody></Table></div>
    <div className="grid gap-2 md:hidden">{pagination.pageItems.map((record) => <article key={record.id} className="rounded-xl border p-3"><div className="flex items-start justify-between gap-3"><div className="min-w-0"><p className="font-semibold">{record.kind}</p><p className="text-xs text-muted-foreground">{record.invoice} · {formatDate(record.createdAt)}</p></div><Badge variant="outline">{record.kind === "Customer return" ? "Sales" : "Purchase"}</Badge></div><p className="mt-2 break-words text-sm text-muted-foreground">{record.reason}</p><div className="mt-3 grid grid-cols-3 gap-2 text-xs"><div><p className="text-muted-foreground">Return</p><p className="font-semibold tabular-nums">{formatMoney(record.returnAmount, currencySymbol)}</p></div><div><p className="text-muted-foreground">Refund</p><p className="font-semibold tabular-nums">{formatMoney(record.refundAmount, currencySymbol)}</p></div><div><p className="text-muted-foreground">Credit note</p><p className="font-semibold tabular-nums">{formatMoney(record.creditNoteAmount, currencySymbol)}</p></div></div></article>)}{!pagination.pageItems.length && <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">{loading ? "Loading returns…" : "No returns match these filters."}</p>}</div>
    <DataListPagination {...pagination} onPageChange={pagination.setPage} onPageSizeChange={pagination.setPageSize} label="returns" />
  </CardContent></Card>;
}

function SummaryCard({ title, value, detail }: { title: string; value: string; detail: string }) { return <Card className="rounded-2xl"><CardContent className="p-4"><p className="text-xs text-muted-foreground">{title}</p><p className="mt-1 text-2xl font-bold tabular-nums">{value}</p><p className="mt-1 text-xs text-muted-foreground">{detail}</p></CardContent></Card>; }
