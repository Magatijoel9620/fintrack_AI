"use client";

import { useEffect, useMemo, useState } from "react";
import { collection, onSnapshot } from "firebase/firestore";
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  Banknote,
  Boxes,
  TrendingUp,
  Wallet,
  PackageCheck,
  PackageX,
  PiggyBank,
  ReceiptText,
  ShoppingCart,
  Sparkles,
  Truck,
} from "lucide-react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useInventory } from "@/context/inventory-context";
import { useApp } from "@/context/app-context";
import { db } from "@/lib/firebase";
import { summarize } from "@/lib/accounting";
import {
  buildDailyBusinessTrendCore,
  comparePeriodValueCore,
  getComparableMonthRanges,
  isInLocalDateRange,
} from "@/lib/business-analytics.mjs";
import type { FinancialAccount } from "@/types";
import { useToast } from "@/hooks/use-toast";

const money = (value: number, symbol: string) =>
  `${symbol}${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type CashPosition = { loading: boolean; total: number; accountCount: number; mismatchedCount: number; hasAccounts: boolean };

function TrendNote({ current, previous, goodWhenUp = true }: { current: number; previous: number; goodWhenUp?: boolean }) {
  const comparison = comparePeriodValueCore(current, previous);
  const positive = comparison.direction === "up" ? goodWhenUp : comparison.direction === "down" ? !goodWhenUp : true;
  const label = comparison.isNew
    ? "New activity"
    : comparison.percentChange === null
      ? "No prior activity"
      : `${Math.abs(comparison.percentChange).toFixed(1)}% ${comparison.direction === "up" ? "up" : comparison.direction === "down" ? "down" : "change"}`;
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${comparison.direction === "flat" ? "text-muted-foreground" : positive ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}`}>
      {comparison.direction === "up" ? <ArrowUpRight className="h-3.5 w-3.5" /> : comparison.direction === "down" ? <ArrowDownRight className="h-3.5 w-3.5" /> : null}
      {label} vs previous month-to-date
    </span>
  );
}

export default function InventoryDashboard() {
  const {
    products, sales, purchases, payments, movements, customers, suppliers,
    salesReturns, purchaseReturns, creditNotes, business, loading, currencySymbol,
  } = useInventory();
  const { expenses, budget } = useApp();
  const { toast } = useToast();
  const [cashPosition, setCashPosition] = useState<CashPosition>({
    loading: true, total: 0, accountCount: 0, mismatchedCount: 0, hasAccounts: false,
  });

  useEffect(() => {
    const firestore = db;
    if (!firestore || !business.id) {
      setCashPosition({ loading: false, total: 0, accountCount: 0, mismatchedCount: 0, hasAccounts: false });
      return;
    }
    setCashPosition((current) => ({ ...current, loading: true }));
    return onSnapshot(
      collection(firestore, "businesses", business.id, "financialAccounts"),
      (snapshot) => {
        const accounts = snapshot.docs.map((document) => ({ ...document.data(), id: document.id } as FinancialAccount));
        const active = accounts.filter((account) => account.isActive !== false);
        const matchingCurrency = active.filter((account) => account.currency === business.currency);
        const mismatchedCount = active.length - matchingCurrency.length;
        const total = matchingCurrency.reduce((sum, account) => {
          const balance = Number(account.currentBalance ?? account.openingBalance ?? 0);
          return sum + (Number.isFinite(balance) ? balance : 0);
        }, 0);
        setCashPosition({ loading: false, total, accountCount: matchingCurrency.length, mismatchedCount, hasAccounts: active.length > 0 });
      },
      (error) => {
        setCashPosition({ loading: false, total: 0, accountCount: 0, mismatchedCount: 0, hasAccounts: false });
        toast({ variant: "destructive", title: "Cash position unavailable", description: error.message });
      },
    );
  }, [business.id, business.currency, toast]);

  const ranges = useMemo(() => getComparableMonthRanges(new Date()), []);
  const currentSales = useMemo(() => sales.filter((sale) => isInLocalDateRange(sale.createdAt, ranges.current.from, ranges.current.to)), [sales, ranges]);
  const previousSales = useMemo(() => sales.filter((sale) => isInLocalDateRange(sale.createdAt, ranges.previous.from, ranges.previous.to)), [sales, ranges]);
  const currentPurchases = useMemo(() => purchases.filter((item) => isInLocalDateRange(item.createdAt, ranges.current.from, ranges.current.to)), [purchases, ranges]);
  const previousPurchases = useMemo(() => purchases.filter((item) => isInLocalDateRange(item.createdAt, ranges.previous.from, ranges.previous.to)), [purchases, ranges]);
  const currentPayments = useMemo(() => payments.filter((item) => isInLocalDateRange(item.createdAt, ranges.current.from, ranges.current.to)), [payments, ranges]);
  const previousPayments = useMemo(() => payments.filter((item) => isInLocalDateRange(item.createdAt, ranges.previous.from, ranges.previous.to)), [payments, ranges]);
  const currentExpenses = useMemo(() => expenses.filter((item) => item.voided !== true && isInLocalDateRange(item.date || item.createdAt, ranges.current.from, ranges.current.to)), [expenses, ranges]);
  const previousExpenses = useMemo(() => expenses.filter((item) => item.voided !== true && isInLocalDateRange(item.date || item.createdAt, ranges.previous.from, ranges.previous.to)), [expenses, ranges]);
  const currentSalesReturns = useMemo(() => salesReturns.filter((item) => isInLocalDateRange(item.createdAt, ranges.current.from, ranges.current.to)), [salesReturns, ranges]);
  const previousSalesReturns = useMemo(() => salesReturns.filter((item) => isInLocalDateRange(item.createdAt, ranges.previous.from, ranges.previous.to)), [salesReturns, ranges]);
  const currentPurchaseReturns = useMemo(() => purchaseReturns.filter((item) => isInLocalDateRange(item.createdAt, ranges.current.from, ranges.current.to)), [purchaseReturns, ranges]);
  const previousPurchaseReturns = useMemo(() => purchaseReturns.filter((item) => isInLocalDateRange(item.createdAt, ranges.previous.from, ranges.previous.to)), [purchaseReturns, ranges]);

  const currentSummary = useMemo(() => summarize(
    currentSales, currentPurchases, currentPayments, products, customers, suppliers,
    {
      expenses: currentExpenses,
      balanceSales: sales,
      balancePurchases: purchases,
      balancePayments: payments,
      creditNotes,
      salesReturns: currentSalesReturns,
      purchaseReturns: currentPurchaseReturns,
      balancesAsOf: ranges.current.to,
    },
  ), [currentSales, currentPurchases, currentPayments, products, customers, suppliers, currentExpenses, sales, purchases, payments, creditNotes, currentSalesReturns, currentPurchaseReturns, ranges]);

  const previousSummary = useMemo(() => summarize(
    previousSales, previousPurchases, previousPayments, products, customers, suppliers,
    {
      expenses: previousExpenses,
      balanceSales: sales,
      balancePurchases: purchases,
      balancePayments: payments,
      creditNotes,
      salesReturns: previousSalesReturns,
      purchaseReturns: previousPurchaseReturns,
      balancesAsOf: ranges.previous.to,
    },
  ), [previousSales, previousPurchases, previousPayments, products, customers, suppliers, previousExpenses, sales, purchases, payments, creditNotes, previousSalesReturns, previousPurchaseReturns, ranges]);

  const todayKey = useMemo(() => {
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  }, []);
  const todaySales = useMemo(() => {
    const grossSales = sales
      .filter((sale) => isInLocalDateRange(sale.createdAt, todayKey, todayKey))
      .reduce((sum, sale) => sum + Number(sale.total || 0), 0);
    const returns = salesReturns
      .filter((record) => isInLocalDateRange(record.createdAt, todayKey, todayKey))
      .reduce((sum, record) => sum + Number(record.returnAmount || 0), 0);
    return Number((grossSales - returns).toFixed(2));
  }, [sales, salesReturns, todayKey]);

  const activeProducts = useMemo(() => products.filter((product) => product.isActive !== false), [products]);
  const outOfStock = activeProducts.filter((product) => product.quantity <= 0);
  const lowStock = activeProducts.filter((product) => product.quantity > 0 && product.quantity <= product.reorderLevel);
  const healthyCount = Math.max(0, activeProducts.length - outOfStock.length - lowStock.length);
  const inventoryValue = currentSummary.inventoryValue;
  const budgetUsage = budget > 0 ? currentSummary.operatingExpenses / budget * 100 : 0;

  const trend = useMemo(() => buildDailyBusinessTrendCore({ sales, salesReturns, expenses, products, days: 14, now: new Date() }), [sales, salesReturns, expenses, products]);
  const recentSales = useMemo(() => [...sales].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, 6), [sales]);
  const monthLabel = `${new Date(`${ranges.current.from}T12:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" })} · month to date`;

  const metrics = [
    { label: "Net sales", value: money(currentSummary.netSales, currencySymbol), note: "After returns and recorded sales tax", previous: previousSummary.netSales, current: currentSummary.netSales, Icon: ShoppingCart, goodWhenUp: true },
    { label: "Gross profit", value: money(currentSummary.grossProfit, currencySymbol), note: `${currentSummary.grossMargin.toFixed(1)}% gross margin`, previous: previousSummary.grossProfit, current: currentSummary.grossProfit, Icon: TrendingUp, goodWhenUp: true },
    { label: "Operating profit", value: money(currentSummary.operatingProfit, currencySymbol), note: "Gross profit less recorded expenses", previous: previousSummary.operatingProfit, current: currentSummary.operatingProfit, Icon: PiggyBank, goodWhenUp: true },
    { label: "Operating expenses", value: money(currentSummary.operatingExpenses, currencySymbol), note: `${currentExpenses.length} active expense records`, previous: previousSummary.operatingExpenses, current: currentSummary.operatingExpenses, Icon: ReceiptText, goodWhenUp: false },
    { label: "Receivables", value: money(currentSummary.customerReceivables, currencySymbol), note: "Outstanding customer invoices", Icon: Wallet },
    { label: "Payables", value: money(currentSummary.supplierPayables, currencySymbol), note: "Outstanding supplier invoices", Icon: Wallet },
    { label: "Inventory value", value: money(inventoryValue, currencySymbol), note: "Current on-hand stock at weighted average cost", Icon: Boxes },
    { label: "Cash & bank position", value: cashPosition.loading ? "Loading…" : cashPosition.accountCount > 0 ? money(cashPosition.total, currencySymbol) : cashPosition.mismatchedCount > 0 ? "Currency mismatch" : cashPosition.hasAccounts ? "No active accounts" : "Not set up", note: cashPosition.hasAccounts ? `${cashPosition.accountCount} matching active account${cashPosition.accountCount === 1 ? "" : "s"}${cashPosition.mismatchedCount ? ` · ${cashPosition.mismatchedCount} currency mismatch` : ""}` : "Add or activate cash, M-Pesa or bank accounts in Treasury", Icon: Banknote },
  ];

  return (
    <div className="space-y-6">
      <section className="relative overflow-hidden rounded-3xl bg-[#11172b] p-6 text-white md:p-8">
        <div className="pointer-events-none absolute -right-10 -top-24 h-72 w-72 rounded-full bg-[#8f82df]/25 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-32 right-1/3 h-64 w-64 rounded-full bg-[#5266b8]/20 blur-3xl" />
        <div className="relative flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[.18em] text-[#c2c3ef]">Executive overview</p>
            <h2 className="mt-3 max-w-2xl font-headline text-3xl font-bold tracking-tight md:text-4xl">Your business, in one clear picture.</h2>
            <p className="mt-3 max-w-2xl text-sm leading-6 text-slate-300">Financial performance, cash position and inventory health for {business.name}.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="border border-white/10 bg-white/10 text-white">{monthLabel}</Badge>
            <span className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-slate-200">
              <span className={`h-2 w-2 rounded-full ${loading ? "bg-amber-400" : "bg-emerald-400"}`} />
              {loading ? "Syncing workspace" : "Workspace connected"}
            </span>
          </div>
        </div>
      </section>

      <section aria-label="Executive business KPIs" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {metrics.map(({ label, value, note, previous, current, Icon, goodWhenUp }) => (
          <Card key={label} className="group relative overflow-hidden rounded-2xl border-border/80 transition-shadow hover:shadow-md">
            <CardContent className="flex min-h-[142px] items-start justify-between gap-3 p-5">
              <div className="min-w-0">
                <p className="text-sm font-medium text-muted-foreground">{label}</p>
                <p className="mt-2 break-words text-2xl font-bold tracking-tight tabular-nums">{value}</p>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">{note}</p>
                {typeof previous === "number" && typeof current === "number" && <div className="mt-2"><TrendNote current={current} previous={previous} goodWhenUp={goodWhenUp} /></div>}
              </div>
              <span className="shrink-0 rounded-xl bg-primary/10 p-2.5 text-primary transition-transform group-hover:scale-105"><Icon className="h-5 w-5" /></span>
            </CardContent>
          </Card>
        ))}
      </section>

      <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.55fr)_minmax(290px,.85fr)]">
        <Card className="min-w-0 rounded-2xl">
          <CardHeader>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div><CardTitle>Trading performance</CardTitle><CardDescription>Net sales, gross profit and operating profit over the last 14 days.</CardDescription></div>
              <Badge variant="outline"><Activity className="mr-1 h-3 w-3" />14 days</Badge>
            </div>
          </CardHeader>
          <CardContent>
            <div className="h-[280px] w-full">
              {trend.some((day) => day.netSales !== 0 || day.operatingProfit !== 0) ? (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={trend} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
                    <XAxis dataKey="label" tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} />
                    <YAxis tickLine={false} axisLine={false} width={66} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} tickFormatter={(value) => `${currencySymbol}${Number(value) >= 1000 ? `${(Number(value) / 1000).toFixed(0)}k` : value}`} />
                    <Tooltip formatter={(value) => money(Number(value), currencySymbol)} contentStyle={{ borderRadius: 12, border: "1px solid hsl(var(--border))", background: "hsl(var(--card))" }} />
                    <Line type="monotone" dataKey="netSales" name="Net sales" stroke="hsl(var(--chart-1))" strokeWidth={2.5} dot={false} activeDot={{ r: 4 }} />
                    <Line type="monotone" dataKey="grossProfit" name="Gross profit" stroke="hsl(var(--chart-2))" strokeWidth={2} dot={false} activeDot={{ r: 4 }} />
                    <Line type="monotone" dataKey="operatingProfit" name="Operating profit" stroke="hsl(var(--chart-3))" strokeWidth={2} dot={false} activeDot={{ r: 4 }} />
                  </LineChart>
                </ResponsiveContainer>
              ) : <div className="grid h-full place-items-center rounded-xl border border-dashed text-center text-sm text-muted-foreground"><div><Sparkles className="mx-auto mb-2 h-6 w-6" /><p>Trading activity will appear here.</p><p className="mt-1 text-xs">Record sales and expenses to establish your trend.</p></div></div>}
            </div>
          </CardContent>
        </Card>

        <Card className="min-w-0 rounded-2xl">
          <CardHeader><CardTitle>Month-to-date snapshot</CardTitle><CardDescription>Recorded money movement and budget position.</CardDescription></CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between gap-3"><div><p className="text-xs text-muted-foreground">Cash inflows</p><p className="mt-1 text-lg font-semibold tabular-nums">{money(currentSummary.cashIn, currencySymbol)}</p></div><span className="rounded-xl bg-emerald-500/10 p-2 text-emerald-600"><ArrowDownRight className="h-5 w-5" /></span></div>
            <div className="flex items-center justify-between gap-3"><div><p className="text-xs text-muted-foreground">Cash paid out</p><p className="mt-1 text-lg font-semibold tabular-nums">{money(currentSummary.cashOut, currencySymbol)}</p></div><span className="rounded-xl bg-amber-500/10 p-2 text-amber-600"><ArrowUpRight className="h-5 w-5" /></span></div>
            <div className="flex items-center justify-between gap-3"><div><p className="text-xs text-muted-foreground">Net cash movement before expenses</p><p className={`mt-1 text-lg font-semibold tabular-nums ${currentSummary.netCashFlow < 0 ? "text-destructive" : ""}`}>{money(currentSummary.netCashFlow, currencySymbol)}</p></div><span className="rounded-xl bg-primary/10 p-2 text-primary"><Wallet className="h-5 w-5" /></span></div>
            <div className="border-t pt-4">
              <div className="mb-2 flex items-center justify-between gap-3"><p className="text-sm font-medium">Monthly expense budget</p><p className="text-sm font-semibold tabular-nums">{budget > 0 ? `${budgetUsage.toFixed(1)}%` : "Not set"}</p></div>
              {budget > 0 ? <><div className="h-2 overflow-hidden rounded-full bg-muted"><div className={`h-full rounded-full ${budgetUsage > 100 ? "bg-destructive" : "bg-primary"}`} style={{ width: `${Math.min(100, Math.max(0, budgetUsage))}%` }} /></div><div className="mt-2 flex justify-between gap-2 text-xs text-muted-foreground"><span>{money(currentSummary.operatingExpenses, currencySymbol)} used</span><span>{money(Math.max(0, budget - currentSummary.operatingExpenses), currencySymbol)} remaining</span></div></> : <p className="text-xs leading-5 text-muted-foreground">Set a monthly expense budget in Budgets to monitor spending against a target.</p>}
            </div>
            {cashPosition.mismatchedCount > 0 && <p className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-700 dark:text-amber-300">Some active financial accounts use a different currency and are excluded from this total.</p>}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card className="rounded-2xl">
          <CardHeader><div className="flex items-center justify-between gap-3"><div><CardTitle>Inventory health</CardTitle><CardDescription>Active catalogue items requiring attention.</CardDescription></div><Boxes className="h-5 w-5 text-muted-foreground" /></div></CardHeader>
          <CardContent className="space-y-4">
            <div className={`flex items-center gap-3 rounded-xl border p-4 ${outOfStock.length + lowStock.length ? "border-amber-500/25 bg-amber-500/[0.06]" : "border-emerald-500/25 bg-emerald-500/[0.06]"}`}>
              <span className="rounded-xl bg-background/80 p-2"><PackageX className={`h-5 w-5 ${outOfStock.length + lowStock.length ? "text-amber-600" : "text-emerald-600"}`} /></span>
              <div className="min-w-0 flex-1"><p className="font-semibold">{outOfStock.length + lowStock.length ? "Stock needs attention" : "Stock levels are healthy"}</p><p className="text-xs text-muted-foreground">{outOfStock.length} out of stock · {lowStock.length} at or below reorder level</p></div>
              <Badge variant={outOfStock.length + lowStock.length ? "outline" : "secondary"}>{outOfStock.length + lowStock.length} alerts</Badge>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl bg-muted/50 p-3"><p className="text-xl font-bold tabular-nums">{healthyCount}</p><p className="text-[11px] text-muted-foreground">Healthy</p></div>
              <div className="rounded-xl bg-muted/50 p-3"><p className="text-xl font-bold tabular-nums">{lowStock.length}</p><p className="text-[11px] text-muted-foreground">Reorder</p></div>
              <div className="rounded-xl bg-muted/50 p-3"><p className="text-xl font-bold tabular-nums">{outOfStock.length}</p><p className="text-[11px] text-muted-foreground">Out of stock</p></div>
            </div>
            <div className="overflow-x-auto rounded-xl border">
            <Table>
              <TableHeader><TableRow><TableHead>Product</TableHead><TableHead>Available</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
              <TableBody>
                {[...outOfStock, ...lowStock].slice(0, 6).map((product) => <TableRow key={product.id}><TableCell className="max-w-[160px] truncate font-medium">{product.name}</TableCell><TableCell>{product.quantity} {product.unit}</TableCell><TableCell>{product.quantity <= 0 ? <Badge variant="destructive">Out of stock</Badge> : <Badge variant="outline">Reorder</Badge>}</TableCell></TableRow>)}
                {!outOfStock.length && !lowStock.length && <TableRow><TableCell colSpan={3} className="h-16 text-center text-sm text-muted-foreground"><PackageCheck className="mr-1 inline h-4 w-4" />No stock alerts.</TableCell></TableRow>}
              </TableBody>
            </Table>
            </div>
          </CardContent>
        </Card>

        <Card className="rounded-2xl">
          <CardHeader><CardTitle>Recent sales</CardTitle><CardDescription>Latest recorded invoices, including their collection status.</CardDescription></CardHeader>
          <CardContent>
            <div className="overflow-x-auto rounded-xl border">
            <Table>
              <TableHeader><TableRow><TableHead>Invoice</TableHead><TableHead>Date</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Total</TableHead></TableRow></TableHeader>
              <TableBody>
                {recentSales.length ? recentSales.map((sale) => <TableRow key={sale.id}><TableCell className="font-medium">{sale.invoiceNumber}</TableCell><TableCell>{Number.isFinite(new Date(sale.createdAt).getTime()) ? new Date(sale.createdAt).toLocaleDateString() : "—"}</TableCell><TableCell>{sale.reversedAt ? <Badge variant="secondary">Reversed</Badge> : Number(sale.amountPaid || 0) >= sale.total ? <Badge variant="secondary">Paid</Badge> : <Badge variant="outline">Part paid</Badge>}</TableCell><TableCell className="text-right font-semibold tabular-nums">{money(sale.total, currencySymbol)}</TableCell></TableRow>) : <TableRow><TableCell colSpan={4} className="h-20 text-center text-muted-foreground">Sales invoices will appear here.</TableCell></TableRow>}
              </TableBody>
            </Table>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3 border-t pt-4">
              <div><p className="text-xs text-muted-foreground">Net sales today · incl. tax and returns</p><p className="mt-1 text-lg font-semibold tabular-nums">{money(todaySales, currencySymbol)}</p></div>
              <div><p className="text-xs text-muted-foreground">Purchases this month</p><p className="mt-1 text-lg font-semibold tabular-nums">{money(currentSummary.purchases, currencySymbol)}</p></div>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card className="rounded-2xl">
        <CardHeader><div className="flex items-center justify-between gap-3"><div><CardTitle>Recent stock movements</CardTitle><CardDescription>Latest receipts, dispatches, returns and adjustments.</CardDescription></div><Truck className="h-5 w-5 text-muted-foreground" /></div></CardHeader>
        <CardContent>
          <div className="overflow-x-auto rounded-xl border">
          <Table>
            <TableHeader><TableRow><TableHead>Product</TableHead><TableHead>Movement</TableHead><TableHead>Reference</TableHead><TableHead className="text-right">Quantity</TableHead></TableRow></TableHeader>
            <TableBody>
              {movements.slice(0, 6).map((movement) => <TableRow key={movement.id}><TableCell className="font-medium">{movement.productName}</TableCell><TableCell><Badge variant="outline">{movement.type}</Badge></TableCell><TableCell>{movement.reference || movement.note || "—"}</TableCell><TableCell className="text-right font-medium tabular-nums"><span className="inline-flex items-center justify-end gap-1">{movement.quantity > 0 ? <ArrowUpRight className="h-3.5 w-3.5 text-emerald-600" /> : <ArrowDownRight className="h-3.5 w-3.5 text-destructive" />}{movement.quantity > 0 ? `+${movement.quantity}` : movement.quantity}</span></TableCell></TableRow>)}
              {!movements.length && <TableRow><TableCell colSpan={4} className="h-20 text-center text-muted-foreground">Stock movements will appear here as you work.</TableCell></TableRow>}
            </TableBody>
          </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
