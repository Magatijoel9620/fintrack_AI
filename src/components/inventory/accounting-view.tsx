"use client";

import { useDeferredValue, useMemo, useRef, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useInventory } from "@/context/inventory-context";
import { useApp } from "@/context/app-context";
import type { PaymentMethod } from "@/types";
import { buildLedger, customerBalanceAsOf, invoiceAging, paymentMethodTotals, summarize, supplierBalanceAsOf } from "@/lib/accounting";
import { ArrowDownLeft, ArrowUpRight, BookOpen, Wallet, RefreshCcw } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { DataListPagination, DataListToolbar } from "@/components/inventory/data-list-controls";
import { usePaginatedList } from "@/hooks/use-paginated-list";

const money = (value: number, symbol: string) => `${symbol}${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const label = (value: string) => value.replaceAll("-", " ").replace(/\b\w/g, (match) => match.toUpperCase());

function isInRange(value: string, from: string, to: string) {
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value;
  const timestamp = new Date(normalized).getTime();
  if (!Number.isFinite(timestamp)) return false;
  const fromTimestamp = from ? new Date(`${from}T00:00:00`).getTime() : Number.NEGATIVE_INFINITY;
  const toTimestamp = to ? new Date(`${to}T23:59:59.999`).getTime() : Number.POSITIVE_INFINITY;
  return timestamp >= fromTimestamp && timestamp <= toTimestamp;
}

export default function AccountingView() {
  const { products, customers, suppliers, sales, purchases, payments, creditNotes, salesReturns, purchaseReturns, currencySymbol, recordAccountPayment } = useInventory();
  const { expenses } = useApp();
  const { toast } = useToast();
  const [type, setType] = useState<"customer" | "supplier">("customer");
  const [partyId, setPartyId] = useState("none");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [reference, setReference] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [savingPayment, setSavingPayment] = useState(false);
  const [partyQuery, setPartyQuery] = useState("");
  const [ledgerQuery, setLedgerQuery] = useState("");
  const [customerAgingQuery, setCustomerAgingQuery] = useState("");
  const [supplierAgingQuery, setSupplierAgingQuery] = useState("");
  const deferredPartyQuery = useDeferredValue(partyQuery);
  const deferredLedgerQuery = useDeferredValue(ledgerQuery);
  const deferredCustomerAgingQuery = useDeferredValue(customerAgingQuery);
  const deferredSupplierAgingQuery = useDeferredValue(supplierAgingQuery);
  const paymentRequest = useRef<{ fingerprint: string; id: string } | null>(null);

  const filteredSales = useMemo(() => sales.filter((sale) => isInRange(sale.createdAt, from, to)), [sales, from, to]);
  const filteredPurchases = useMemo(() => purchases.filter((purchase) => isInRange(purchase.createdAt, from, to)), [purchases, from, to]);
  const filteredPayments = useMemo(() => payments.filter((payment) => isInRange(payment.createdAt, from, to)), [payments, from, to]);
  const filteredExpenses = useMemo(() => expenses.filter((expense) => expense.voided !== true && isInRange(expense.date, from, to)), [expenses, from, to]);
  const filteredSalesReturns = useMemo(() => salesReturns.filter((record) => isInRange(record.createdAt, from, to)), [salesReturns, from, to]);
  const filteredPurchaseReturns = useMemo(() => purchaseReturns.filter((record) => isInRange(record.createdAt, from, to)), [purchaseReturns, from, to]);

  const summary = useMemo(() => summarize(
    filteredSales,
    filteredPurchases,
    filteredPayments,
    products,
    customers,
    suppliers,
    {
      expenses: filteredExpenses,
      balanceSales: sales,
      balancePurchases: purchases,
      balancePayments: payments,
      creditNotes,
      salesReturns: filteredSalesReturns,
      purchaseReturns: filteredPurchaseReturns,
      balancesAsOf: to || undefined,
    },
  ), [filteredSales, filteredPurchases, filteredPayments, filteredExpenses, filteredSalesReturns, filteredPurchaseReturns, products, customers, suppliers, sales, purchases, payments, creditNotes, to]);

  const ledger = useMemo(
    () => buildLedger(filteredSales, filteredPurchases, filteredPayments, customers, suppliers, filteredSalesReturns, filteredPurchaseReturns),
    [filteredSales, filteredPurchases, filteredPayments, customers, suppliers, filteredSalesReturns, filteredPurchaseReturns],
  );
  const methods = useMemo(() => paymentMethodTotals(filteredSales, filteredPurchases, filteredPayments), [filteredSales, filteredPurchases, filteredPayments]);
  const customerBalances = useMemo(() => customers
    .map((customer) => ({ ...customer, balance: customerBalanceAsOf(customer, sales, payments, to || undefined, creditNotes) }))
    .filter((customer) => customer.balance > 0), [customers, sales, payments, creditNotes, to]);
  const supplierBalances = useMemo(() => suppliers
    .map((supplier) => ({ ...supplier, balance: supplierBalanceAsOf(supplier, purchases, payments, to || undefined, creditNotes) }))
    .filter((supplier) => supplier.balance > 0), [suppliers, purchases, payments, creditNotes, to]);
  const rows = type === "customer" ? customerBalances : supplierBalances;
  const customerAging = useMemo(
    () => invoiceAging(sales, payments, "customer", to || undefined, creditNotes),
    [sales, payments, creditNotes, to],
  );
  const supplierAging = useMemo(
    () => invoiceAging(purchases, payments, "supplier", to || undefined, creditNotes),
    [purchases, payments, creditNotes, to],
  );
  const customerNames = useMemo(() => new Map(customers.map((customer) => [customer.id, customer.name])), [customers]);
  const supplierNames = useMemo(() => new Map(suppliers.map((supplier) => [supplier.id, supplier.name])), [suppliers]);
  const filteredPartyRows = useMemo(() => {
    const needle = deferredPartyQuery.trim().toLocaleLowerCase();
    return rows.filter((row) => !needle || `${row.name} ${row.phone ?? ""} ${row.email ?? ""}`.toLocaleLowerCase().includes(needle));
  }, [rows, deferredPartyQuery]);
  const partyPagination = usePaginatedList(filteredPartyRows, 10);
  const filteredLedger = useMemo(() => {
    const needle = deferredLedgerQuery.trim().toLocaleLowerCase();
    return ledger.filter((entry) => !needle || `${entry.date} ${entry.type} ${entry.reference} ${entry.party}`.toLocaleLowerCase().includes(needle));
  }, [ledger, deferredLedgerQuery]);
  const ledgerPagination = usePaginatedList(filteredLedger, 10);
  const filteredCustomerAging = useMemo(() => {
    const needle = deferredCustomerAgingQuery.trim().toLocaleLowerCase();
    return customerAging.rows.filter((row) => !needle || `${row.invoiceNumber} ${customerNames.get(row.partyId) ?? ""}`.toLocaleLowerCase().includes(needle));
  }, [customerAging.rows, customerNames, deferredCustomerAgingQuery]);
  const customerAgingPagination = usePaginatedList(filteredCustomerAging, 10);
  const filteredSupplierAging = useMemo(() => {
    const needle = deferredSupplierAgingQuery.trim().toLocaleLowerCase();
    return supplierAging.rows.filter((row) => !needle || `${row.invoiceNumber} ${supplierNames.get(row.partyId) ?? ""}`.toLocaleLowerCase().includes(needle));
  }, [supplierAging.rows, supplierNames, deferredSupplierAgingQuery]);
  const supplierAgingPagination = usePaginatedList(filteredSupplierAging, 10);

  const submit = async () => {
    const numericAmount = Number(amount);
    if (partyId === "none" || !Number.isFinite(numericAmount) || numericAmount <= 0 || savingPayment) return;
    const paymentPayload = { partyType: type, partyId, amount: numericAmount, paymentMethod: method, reference: reference.trim() || undefined };
    const fingerprint = JSON.stringify(paymentPayload);
    if (!paymentRequest.current || paymentRequest.current.fingerprint !== fingerprint) {
      paymentRequest.current = { fingerprint, id: `pay-${crypto.randomUUID().replaceAll("-", "")}` };
    }
    setSavingPayment(true);
    try {
      await recordAccountPayment({ ...paymentPayload, id: paymentRequest.current.id });
      paymentRequest.current = null;
      setAmount("");
      setReference("");
      setPartyId("none");
    } catch (error) {
      toast({ variant: "destructive", title: "Payment was not recorded", description: error instanceof Error ? error.message : "Check the amount and try again." });
    } finally {
      setSavingPayment(false);
    }
  };

  const asOfLabel = to ? new Date(`${to}T12:00:00`).toLocaleDateString() : "today";

  return (
    <div className="space-y-6">
      <section className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[.16em] text-primary">Financial control</p>
          <h2 className="mt-1 text-2xl font-bold tracking-tight sm:text-3xl">Accounting</h2>
          <p className="text-sm text-muted-foreground">Sales, purchases, operating expenses, balances and cash reconciliation.</p>
        </div>
        <div className="flex flex-wrap items-end gap-2 rounded-2xl border bg-card p-3">
          <div><Label htmlFor="accounting-from" className="text-xs">From</Label><Input id="accounting-from" type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} /></div>
          <div><Label htmlFor="accounting-to" className="text-xs">To</Label><Input id="accounting-to" type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} /></div>
          <Button variant="outline" className="h-10" onClick={() => { setFrom(""); setTo(""); }}><RefreshCcw className="mr-2 h-4 w-4" />All time</Button>
        </div>
      </section>

      <section aria-label="Financial performance" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <Metric title="Net sales" value={money(summary.netSales, currencySymbol)} note={`Gross incl. tax ${money(summary.grossSales, currencySymbol)}`} />
        <Metric title="Cost of goods sold" value={money(summary.cogs, currencySymbol)} note="Recorded product cost at sale" />
        <Metric title="Gross profit" value={money(summary.grossProfit, currencySymbol)} note={`${summary.grossMargin.toFixed(1)}% gross margin`} />
        <Metric title="Operating expenses" value={money(summary.operatingExpenses, currencySymbol)} note={`${filteredExpenses.length} expense record${filteredExpenses.length === 1 ? "" : "s"} in this period`} />
        <Metric title="Operating profit" value={money(summary.operatingProfit, currencySymbol)} note="Gross profit less recorded operating expenses" emphasis />
        <Metric title="Sales returns" value={money(summary.salesReturns, currencySymbol)} note={`${filteredSalesReturns.length} customer return record${filteredSalesReturns.length === 1 ? "" : "s"}`} />
        <Metric title="Purchase returns" value={money(summary.purchaseReturns, currencySymbol)} note={`${filteredPurchaseReturns.length} supplier return record${filteredPurchaseReturns.length === 1 ? "" : "s"}`} />
        <Metric title="Inventory value" value={money(summary.inventoryValue, currencySymbol)} note="Current stock valuation" />
      </section>

      <section aria-label="Outstanding balances and cash" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric title={`Receivables · ${asOfLabel}`} value={money(summary.customerReceivables, currencySymbol)} note="Outstanding customer balances at period end" />
        <Metric title={`Payables · ${asOfLabel}`} value={money(summary.supplierPayables, currencySymbol)} note="Outstanding supplier balances at period end" />
        <Metric title="Cash received" value={money(summary.cashIn, currencySymbol)} note="Sales collected and customer payments in period" />
        <Metric title="Cash paid to suppliers" value={money(summary.cashOut, currencySymbol)} note="Purchases paid and supplier payments in period" />
      </section>

      <Card className="rounded-2xl">
        <CardContent className="grid gap-4 p-5 sm:grid-cols-3">
          <div><p className="text-sm text-muted-foreground">Net cash flow before expenses</p><p className="mt-1 text-xl font-bold tabular-nums">{money(summary.netCashFlow, currencySymbol)}</p></div>
          <div><p className="text-sm text-muted-foreground">Recorded operating expenses</p><p className="mt-1 text-xl font-bold tabular-nums">{money(summary.operatingExpenses, currencySymbol)}</p></div>
          <div><p className="text-sm text-muted-foreground">Cash after recorded expenses (estimate)</p><p className="mt-1 text-xl font-bold tabular-nums">{money(summary.cashAfterExpenses, currencySymbol)}</p><p className="text-xs text-muted-foreground">Assumes all recorded expenses have been paid.</p></div>
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-[360px_1fr]">
        <Card className="rounded-2xl">
          <CardHeader><CardTitle>Record account payment</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-2">
              <Button variant={type === "customer" ? "default" : "outline"} onClick={() => { setType("customer"); setPartyId("none"); }}><ArrowDownLeft className="mr-2 h-4 w-4" />Customer</Button>
              <Button variant={type === "supplier" ? "default" : "outline"} onClick={() => { setType("supplier"); setPartyId("none"); }}><ArrowUpRight className="mr-2 h-4 w-4" />Supplier</Button>
            </div>
            <div><Label htmlFor="account-payment-party">{label(type)}</Label><Select value={partyId} onValueChange={setPartyId}><SelectTrigger id="account-payment-party" className="mt-1"><SelectValue placeholder={`Select ${type}`} /></SelectTrigger><SelectContent><SelectItem value="none">Select {type}</SelectItem>{rows.map((row) => <SelectItem key={row.id} value={row.id}>{row.name} — {money(row.balance, currencySymbol)}</SelectItem>)}</SelectContent></Select></div>
            <div><Label htmlFor="account-payment-amount">Amount</Label><Input id="account-payment-amount" className="mt-1" type="number" min="0.01" step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} /></div>
            <div><Label htmlFor="account-payment-method">Payment method</Label><Select value={method} onValueChange={(value) => setMethod(value as PaymentMethod)}><SelectTrigger id="account-payment-method" className="mt-1"><SelectValue /></SelectTrigger><SelectContent>{["cash", "mpesa", "card", "other"].map((value) => <SelectItem key={value} value={value}>{value === "mpesa" ? "M-Pesa" : label(value)}</SelectItem>)}</SelectContent></Select></div>
            <div><Label htmlFor="account-payment-reference">Reference</Label><Input id="account-payment-reference" className="mt-1" value={reference} onChange={(event) => setReference(event.target.value)} placeholder="Receipt / transaction no." /></div>
            <p className="text-xs leading-5 text-muted-foreground">Payments are automatically allocated to the oldest outstanding invoices first. The allocation is saved with the payment record.</p>
            <Button className="w-full" onClick={() => void submit()} disabled={savingPayment || partyId === "none" || !amount || Number(amount) <= 0}><Wallet className="mr-2 h-4 w-4" />{savingPayment ? "Recording payment…" : "Record payment"}</Button>
          </CardContent>
        </Card>

        <Card className="rounded-2xl">
          <CardHeader><CardTitle>{type === "customer" ? "Outstanding customer balances" : "Outstanding supplier balances"}</CardTitle><p className="text-sm text-muted-foreground">Balances are calculated as of {asOfLabel}, including invoices and payments before the selected start date.</p></CardHeader>
          <CardContent className="space-y-4">
            <DataListToolbar value={partyQuery} onChange={(value) => { setPartyQuery(value); partyPagination.resetPage(); }} placeholder={`Search ${type} name, phone or email…`} resultCount={filteredPartyRows.length} resultLabel="accounts" />
            {partyPagination.pageItems.length ? <div className="grid gap-2">{partyPagination.pageItems.map((row) => <div key={row.id} className="flex items-center justify-between gap-3 rounded-xl border p-4"><div className="min-w-0"><p className="break-words font-medium">{row.name}</p><p className="break-all text-xs text-muted-foreground">{row.phone || row.email || "No contact details"}</p></div><Badge variant="destructive" className="shrink-0">{money(row.balance, currencySymbol)}</Badge></div>)}</div> : <p className="py-12 text-center text-muted-foreground">{rows.length ? "No balances match your search." : "No outstanding balances."}</p>}
            <DataListPagination {...partyPagination} onPageChange={partyPagination.setPage} onPageSizeChange={partyPagination.setPageSize} label="accounts" />
          </CardContent>
        </Card>
      </div>

      <section aria-label="Invoice ageing" className="grid gap-4 xl:grid-cols-2">
        <Card className="rounded-2xl">
          <CardHeader>
            <CardTitle>Receivables ageing</CardTitle>
            <p className="text-sm text-muted-foreground">Open customer invoices grouped by age from invoice date, as of {asOfLabel}. This is invoice-age reporting, not contractual overdue status.</p>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-4 gap-2">
              {(["0-30", "31-60", "61-90", "91+"] as const).map((bucket) => <div key={bucket} className="rounded-xl bg-muted/50 p-2"><p className="text-[11px] text-muted-foreground">{bucket} days</p><p className="mt-1 text-sm font-semibold tabular-nums">{money(customerAging.buckets[bucket], currencySymbol)}</p></div>)}
            </div>
            <DataListToolbar value={customerAgingQuery} onChange={(value) => { setCustomerAgingQuery(value); customerAgingPagination.resetPage(); }} placeholder="Search customer invoice…" resultCount={filteredCustomerAging.length} resultLabel="invoices" />
            <div className="overflow-x-auto">
              <Table><TableHeader><TableRow><TableHead>Invoice</TableHead><TableHead>Customer</TableHead><TableHead className="text-right">Age</TableHead><TableHead className="text-right">Balance</TableHead></TableRow></TableHeader>
                <TableBody>{customerAgingPagination.pageItems.length ? customerAgingPagination.pageItems.map((row) => <TableRow key={row.invoiceId}><TableCell className="font-medium">{row.invoiceNumber}</TableCell><TableCell>{customerNames.get(row.partyId) || "Unknown customer"}</TableCell><TableCell className="text-right tabular-nums">{row.ageDays}d</TableCell><TableCell className="text-right font-medium tabular-nums">{money(row.balance, currencySymbol)}</TableCell></TableRow>) : <TableRow><TableCell colSpan={4} className="h-20 text-center text-muted-foreground">No open customer invoices match this search.</TableCell></TableRow>}</TableBody>
              </Table>
            </div>
            <DataListPagination {...customerAgingPagination} onPageChange={customerAgingPagination.setPage} onPageSizeChange={customerAgingPagination.setPageSize} label="customer invoices" />
            <div className="flex justify-between border-t pt-3 font-semibold"><span>Total receivables</span><span className="tabular-nums">{money(customerAging.total, currencySymbol)}</span></div>
          </CardContent>
        </Card>
        <Card className="rounded-2xl">
          <CardHeader>
            <CardTitle>Payables ageing</CardTitle>
            <p className="text-sm text-muted-foreground">Open supplier invoices grouped by age from invoice date, as of {asOfLabel}. This is invoice-age reporting, not contractual overdue status.</p>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-4 gap-2">
              {(["0-30", "31-60", "61-90", "91+"] as const).map((bucket) => <div key={bucket} className="rounded-xl bg-muted/50 p-2"><p className="text-[11px] text-muted-foreground">{bucket} days</p><p className="mt-1 text-sm font-semibold tabular-nums">{money(supplierAging.buckets[bucket], currencySymbol)}</p></div>)}
            </div>
            <DataListToolbar value={supplierAgingQuery} onChange={(value) => { setSupplierAgingQuery(value); supplierAgingPagination.resetPage(); }} placeholder="Search supplier invoice…" resultCount={filteredSupplierAging.length} resultLabel="invoices" />
            <div className="overflow-x-auto">
              <Table><TableHeader><TableRow><TableHead>Invoice</TableHead><TableHead>Supplier</TableHead><TableHead className="text-right">Age</TableHead><TableHead className="text-right">Balance</TableHead></TableRow></TableHeader>
                <TableBody>{supplierAgingPagination.pageItems.length ? supplierAgingPagination.pageItems.map((row) => <TableRow key={row.invoiceId}><TableCell className="font-medium">{row.invoiceNumber}</TableCell><TableCell>{supplierNames.get(row.partyId) || "Unknown supplier"}</TableCell><TableCell className="text-right tabular-nums">{row.ageDays}d</TableCell><TableCell className="text-right font-medium tabular-nums">{money(row.balance, currencySymbol)}</TableCell></TableRow>) : <TableRow><TableCell colSpan={4} className="h-20 text-center text-muted-foreground">No open supplier invoices match this search.</TableCell></TableRow>}</TableBody>
              </Table>
            </div>
            <DataListPagination {...supplierAgingPagination} onPageChange={supplierAgingPagination.setPage} onPageSizeChange={supplierAgingPagination.setPageSize} label="supplier invoices" />
            <div className="flex justify-between border-t pt-3 font-semibold"><span>Total payables</span><span className="tabular-nums">{money(supplierAging.total, currencySymbol)}</span></div>
          </CardContent>
        </Card>
      </section>

      <Card className="rounded-2xl">
        <CardHeader><CardTitle>Cash & M-Pesa summary</CardTitle><p className="text-sm text-muted-foreground">Transaction-level cash movements, including customer refunds and supplier reimbursements. Use Treasury for account reconciliation.</p></CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <Table><TableHeader><TableRow><TableHead>Method</TableHead><TableHead className="text-right">Sales received</TableHead><TableHead className="text-right">Collections</TableHead><TableHead className="text-right">Purchases paid</TableHead><TableHead className="text-right">Supplier payments</TableHead><TableHead className="text-right">Net</TableHead></TableRow></TableHeader>
              <TableBody>{methods.map((item) => { const incoming = item.salesIn + item.customerCollections; const outgoing = item.purchaseOut + item.supplierPayments; return <TableRow key={item.method}><TableCell className="font-medium">{item.method === "mpesa" ? "M-Pesa" : label(item.method)}</TableCell><TableCell className="text-right tabular-nums">{money(item.salesIn, currencySymbol)}</TableCell><TableCell className="text-right tabular-nums">{money(item.customerCollections, currencySymbol)}</TableCell><TableCell className="text-right tabular-nums">{money(item.purchaseOut, currencySymbol)}</TableCell><TableCell className="text-right tabular-nums">{money(item.supplierPayments, currencySymbol)}</TableCell><TableCell className="text-right font-semibold tabular-nums">{money(incoming - outgoing, currencySymbol)}</TableCell></TableRow>; })}</TableBody>
            </Table>
          </div>
          <Separator className="my-4" />
          <div className="flex flex-wrap justify-between gap-2 font-semibold"><span>Net cash flow before operating expenses</span><span className="tabular-nums">{money(summary.netCashFlow, currencySymbol)}</span></div>
        </CardContent>
      </Card>

      <Card className="rounded-2xl">
        <CardHeader><CardTitle><BookOpen className="mr-2 inline h-5 w-5" />General ledger</CardTitle><p className="text-sm text-muted-foreground">Receivables and payables control-account movements. Returns reduce the relevant control balance through credit notes or cash refunds.</p></CardHeader>
        <CardContent className="space-y-4">
          <DataListToolbar value={ledgerQuery} onChange={(value) => { setLedgerQuery(value); ledgerPagination.resetPage(); }} placeholder="Search date, entry type, reference or party…" resultCount={filteredLedger.length} resultLabel="ledger entries" />
          <div className="overflow-x-auto">
            <Table><TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Type</TableHead><TableHead>Reference</TableHead><TableHead>Party</TableHead><TableHead className="text-right">Debit</TableHead><TableHead className="text-right">Credit</TableHead><TableHead className="text-right">Cash In</TableHead><TableHead className="text-right">Cash Out</TableHead></TableRow></TableHeader>
              <TableBody>{ledgerPagination.pageItems.length ? ledgerPagination.pageItems.map((entry) => <TableRow key={entry.id}><TableCell className="whitespace-nowrap">{new Date(entry.date).toLocaleString()}</TableCell><TableCell><Badge variant="outline">{label(entry.type)}</Badge></TableCell><TableCell>{entry.reference}</TableCell><TableCell>{entry.party}</TableCell><TableCell className="text-right tabular-nums">{entry.debit ? money(entry.debit, currencySymbol) : "—"}</TableCell><TableCell className="text-right tabular-nums">{entry.credit ? money(entry.credit, currencySymbol) : "—"}</TableCell><TableCell className="text-right tabular-nums">{entry.cashIn ? money(entry.cashIn, currencySymbol) : "—"}</TableCell><TableCell className="text-right tabular-nums">{entry.cashOut ? money(entry.cashOut, currencySymbol) : "—"}</TableCell></TableRow>) : <TableRow><TableCell colSpan={8} className="h-24 text-center text-muted-foreground">No ledger entries match this search and period.</TableCell></TableRow>}</TableBody>
            </Table>
          </div>
          <DataListPagination {...ledgerPagination} onPageChange={ledgerPagination.setPage} onPageSizeChange={ledgerPagination.setPageSize} label="ledger entries" />
        </CardContent>
      </Card>

      <div className="grid gap-4 md:grid-cols-3">
        <Metric title="Purchases" value={money(summary.purchases, currencySymbol)} note={`Purchase tax ${money(summary.purchaseTax, currencySymbol)}`} />
        <Metric title="Customer collections" value={money(summary.customerCollections, currencySymbol)} note="Sales receipts plus later collections" />
        <Metric title="Supplier payments" value={money(summary.supplierPayments, currencySymbol)} note="Purchase receipts plus later payments" />
      </div>
    </div>
  );
}

function Metric({ title, value, note, emphasis = false }: { title: string; value: string; note: string; emphasis?: boolean }) {
  return <Card className={emphasis ? "rounded-2xl border-primary/30 bg-primary/[0.035]" : "rounded-2xl"}>
    <CardContent className="p-5"><p className="text-sm text-muted-foreground">{title}</p><p className="mt-1 text-xl font-bold tracking-tight tabular-nums sm:text-2xl">{value}</p><p className="mt-1 text-xs leading-5 text-muted-foreground">{note}</p></CardContent>
  </Card>;
}
