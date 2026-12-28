"use client";

import { useDeferredValue, useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { BarChart3, CalendarRange, RefreshCcw, TrendingUp, Wallet, ReceiptText, PiggyBank, FileSpreadsheet, Download, Printer, Tags } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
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
import { invoiceAging, saleCOGS, summarize } from "@/lib/accounting";
import { buildProductProfitabilityCore, calculateRecordedTaxSummaryCore, summarizeExpensesByCategoryCore } from "@/lib/business-analytics.mjs";
import { buildCsv, buildXlsxWorkbook, buildPrintableReportHtml } from "@/lib/report-export.mjs";
import type { ExportSheet } from "@/lib/report-export.mjs";
import { useToast } from "@/hooks/use-toast";
import type { PaymentMethod } from "@/types";
import { DataListPagination, DataListToolbar } from "@/components/inventory/data-list-controls";
import { usePaginatedList } from "@/hooks/use-paginated-list";

const money = (value: number, symbol: string) =>
  `${symbol}${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const unitMoney = (value: number, symbol: string) =>
  `${symbol}${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;

const palette = [
  "hsl(var(--chart-1))",
  "hsl(var(--chart-2))",
  "hsl(var(--chart-3))",
  "hsl(var(--chart-4))",
  "hsl(var(--chart-5))",
];

function dateValue(value: string): number {
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value;
  const result = new Date(normalized).getTime();
  return Number.isFinite(result) ? result : 0;
}

export default function ReportsView() {
  const { business, products, sales, purchases, payments, customers, suppliers, creditNotes, salesReturns, purchaseReturns, currencySymbol } = useInventory();
  const { expenses } = useApp();
  const { toast } = useToast();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [productQuery, setProductQuery] = useState("");
  const [inventoryQuery, setInventoryQuery] = useState("");
  const deferredProductQuery = useDeferredValue(productQuery);
  const deferredInventoryQuery = useDeferredValue(inventoryQuery);

  const filtered = (value: string) => {
    const timestamp = dateValue(value);
    return (!from || timestamp >= new Date(`${from}T00:00:00`).getTime())
      && (!to || timestamp <= new Date(`${to}T23:59:59.999`).getTime());
  };

  const filteredSales = sales.filter((sale) => filtered(sale.createdAt));
  const filteredPurchases = purchases.filter((purchase) => filtered(purchase.createdAt));
  const filteredPayments = payments.filter((payment) => filtered(payment.createdAt));
  const filteredExpenseHistory = expenses.filter((expense) => filtered(expense.date || expense.createdAt || ""));
  const filteredExpenses = filteredExpenseHistory.filter((expense) => expense.voided !== true);
  const filteredSalesReturns = salesReturns.filter((record) => filtered(record.createdAt));
  const filteredPurchaseReturns = purchaseReturns.filter((record) => filtered(record.createdAt));
  const summary = useMemo(
    () => summarize(filteredSales, filteredPurchases, filteredPayments, products, customers, suppliers, {
      expenses: filteredExpenses,
      salesReturns: filteredSalesReturns,
      purchaseReturns: filteredPurchaseReturns,
      // Reported receivables/payables are point-in-time balances, not merely
      // movements originating inside the selected reporting window.
      balanceSales: sales,
      balancePurchases: purchases,
      balancePayments: payments,
      creditNotes,
      balancesAsOf: to || undefined,
    }),
    [filteredSales, filteredPurchases, filteredPayments, filteredExpenses, products, customers, suppliers, sales, purchases, payments, creditNotes, to],
  );

  const taxSummary = useMemo(() => calculateRecordedTaxSummaryCore({
    sales, purchases, salesReturns, purchaseReturns,
    from: from || undefined,
    to: to || undefined,
  }), [sales, purchases, salesReturns, purchaseReturns, from, to]);

  const expenseBreakdown = useMemo(
    () => summarizeExpensesByCategoryCore(expenses, from || undefined, to || undefined),
    [expenses, from, to],
  );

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

  const productPerformance = useMemo(
    () => buildProductProfitabilityCore({
      sales: filteredSales,
      allSales: sales,
      salesReturns: filteredSalesReturns,
      allSalesReturns: salesReturns,
      products,
    }),
    [filteredSales, sales, filteredSalesReturns, products],
  );

  const filteredProductPerformance = useMemo(() => {
    const needle = deferredProductQuery.trim().toLocaleLowerCase();
    return productPerformance.filter((item) => !needle || item.name.toLocaleLowerCase().includes(needle));
  }, [productPerformance, deferredProductQuery]);
  const productPagination = usePaginatedList(filteredProductPerformance, 10);
  const filteredInventory = useMemo(() => {
    const needle = deferredInventoryQuery.trim().toLocaleLowerCase();
    return products.filter((product) => product.isActive !== false && (!needle || `${product.name} ${product.sku} ${product.category} ${product.barcode ?? ""}`.toLocaleLowerCase().includes(needle)));
  }, [products, deferredInventoryQuery]);
  const inventoryPagination = usePaginatedList(filteredInventory, 10);

  const trend = useMemo(() => {
    if (!filteredSales.length) return [];
    const timestamps = filteredSales.map((sale) => dateValue(sale.createdAt)).filter(Boolean);
    const span = Math.max(...timestamps) - Math.min(...timestamps);
    const daily = span <= 45 * 24 * 60 * 60 * 1000;
    const buckets = new Map<string, { label: string; revenue: number; grossProfit: number }>();

    filteredSales.forEach((sale) => {
      const date = new Date(sale.createdAt);
      if (!Number.isFinite(date.getTime())) return;
      const key = daily
        ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
        : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
      const label = daily
        ? date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
        : date.toLocaleDateString(undefined, { month: "short", year: "2-digit" });
      const current = buckets.get(key) ?? { label, revenue: 0, grossProfit: 0 };
      current.revenue += sale.total - sale.tax;
      current.grossProfit += sale.total - sale.tax - saleCOGS(sale, products);
      buckets.set(key, current);
    });

    filteredSalesReturns.forEach((record) => {
      const date = new Date(record.createdAt);
      if (!Number.isFinite(date.getTime())) return;
      const key = daily
        ? `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
        : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
      const label = daily
        ? date.toLocaleDateString(undefined, { month: "short", day: "numeric" })
        : date.toLocaleDateString(undefined, { month: "short", year: "2-digit" });
      const current = buckets.get(key) ?? { label, revenue: 0, grossProfit: 0 };
      const returnedNet = Number(record.returnNetAmount ?? record.returnAmount ?? 0);
      const returnedCogs = Number(record.costOfGoodsReturned ?? record.items.reduce((sum, item) => sum + item.quantity * Number(item.unitCost || 0), 0));
      current.revenue -= returnedNet;
      current.grossProfit -= returnedNet - returnedCogs;
      buckets.set(key, current);
    });

    return [...buckets.entries()]
      .sort(([first], [second]) => first.localeCompare(second))
      .map(([, value]) => ({ ...value, revenue: Number(value.revenue.toFixed(2)), grossProfit: Number(value.grossProfit.toFixed(2)) }));
  }, [filteredSales, filteredSalesReturns, products]);

  const paymentMix = useMemo(() => {
    const methods: PaymentMethod[] = ["cash", "mpesa", "card", "credit", "other"];
    return methods
      .map((method) => ({
        name: method === "mpesa" ? "M-Pesa" : method[0].toUpperCase() + method.slice(1),
        value: filteredSales.filter((sale) => sale.paymentMethod === method).reduce((sum, sale) => sum + sale.total, 0),
      }))
      .filter((item) => item.value > 0);
  }, [filteredSales]);

  const activeProducts = products.filter((product) => product.isActive !== false);
  const stockHealth = useMemo(() => {
    const out = activeProducts.filter((product) => product.quantity <= 0).length;
    const reorder = activeProducts.filter((product) => product.quantity > 0 && product.quantity <= product.reorderLevel).length;
    const healthy = Math.max(0, activeProducts.length - out - reorder);
    return [
      { name: "Healthy", value: healthy },
      { name: "Reorder", value: reorder },
      { name: "Out of stock", value: out },
    ].filter((item) => item.value > 0);
  }, [activeProducts]);

  const topProducts = productPerformance.slice(0, 8).reverse();
  const reportCards = [
    { label: "Net sales", value: money(summary.netSales, currencySymbol), note: "After returns and recorded tax", Icon: TrendingUp, span: "lg:col-span-2" },
    { label: "Gross profit", value: money(summary.grossProfit, currencySymbol), note: `${summary.grossMargin.toFixed(1)}% gross margin`, Icon: Wallet, span: "lg:col-span-2" },
    { label: "Operating expenses", value: money(summary.operatingExpenses, currencySymbol), note: `${filteredExpenses.length} recorded expense${filteredExpenses.length === 1 ? "" : "s"}`, Icon: ReceiptText, span: "lg:col-span-2" },
    { label: "Operating profit", value: money(summary.operatingProfit, currencySymbol), note: "Gross profit less operating expenses", Icon: PiggyBank, span: "lg:col-span-2" },
    { label: "Cost of goods sold", value: money(summary.cogs, currencySymbol), note: "After returned goods", Icon: BarChart3, span: "lg:col-span-2" },
    { label: "Customer returns", value: money(summary.salesReturns, currencySymbol), note: `${filteredSalesReturns.length} recorded return(s)`, Icon: ReceiptText, span: "lg:col-span-2" },
    { label: "Supplier returns", value: money(summary.purchaseReturns, currencySymbol), note: `${filteredPurchaseReturns.length} recorded return(s)`, Icon: ReceiptText, span: "lg:col-span-2" },
    { label: "Inventory value", value: money(summary.inventoryValue, currencySymbol), note: "Current stock valuation", Icon: CalendarRange, span: "lg:col-span-2" },
    { label: "Receivables", value: money(customerAging.total, currencySymbol), note: "Outstanding customer invoices at period end", Icon: Wallet, span: "lg:col-span-2" },
    { label: "Payables", value: money(supplierAging.total, currencySymbol), note: "Outstanding supplier invoices at period end", Icon: Wallet, span: "lg:col-span-2" },
    { label: "Net cash movement", value: money(summary.netCashFlow, currencySymbol), note: "Recorded collections and payments before expenses", Icon: PiggyBank, span: "lg:col-span-2" },
  ];

  const exportSheets = useMemo<ExportSheet[]>(() => {
    const fmtDate = (value?: string) => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString() : "";
    const grossSalesBeforeReturns = filteredSales.reduce((sum, item) => sum + Number(item.total || 0), 0);
    const summaryRows: Array<Array<string | number | null>> = [
      ["Gross sales incl. recorded tax", grossSalesBeforeReturns],
      ["Less: sales returns", -summary.salesReturns],
      ["Net sales incl. recorded tax", summary.grossSales],
      ["Less: recorded output tax", -taxSummary.netOutputTax],
      ["Net sales excluding recorded tax", summary.netSales],
      ["Cost of goods sold", -summary.cogs],
      ["Gross profit", summary.grossProfit],
      ["Operating expenses", -summary.operatingExpenses],
      ["Operating profit", summary.operatingProfit],
      ["Inventory valuation (current)", summary.inventoryValue],
      ["Receivables at period end", customerAging.total],
      ["Payables at period end", supplierAging.total],
      ["Cash inflows", summary.cashIn],
      ["Cash outflows", summary.cashOut],
      ["Net cash movement before expenses", summary.netCashFlow],
    ];
    const taxRows: Array<Array<string | number | null>> = [
      ["Output tax on sales", taxSummary.outputTax],
      ["Less: output tax on sales returns", -taxSummary.outputTaxReversed],
      ["Net recorded output tax", taxSummary.netOutputTax],
      ["Input tax on purchases", taxSummary.inputTax],
      ["Less: input tax on purchase returns", -taxSummary.inputTaxReversed],
      ["Net recorded input tax", taxSummary.netInputTax],
      ["Net recorded tax position", taxSummary.netTaxPosition],
    ];
    const transactionColumns = ["Date", "Type", "Reference", "Party / Description", "Amount", "Recorded tax", "Amount paid / refunded", "Payment method", "Status", "Notes"];
    const transactionRows: Array<Array<string | number | null>> = [
      ...filteredSales.map((item) => [fmtDate(item.createdAt), "Sale", item.invoiceNumber, customers.find((person) => person.id === item.customerId)?.name || "Walk-in customer", item.total, item.tax, item.amountPaid, item.paymentMethod, item.reversedAt ? "Reversed" : Number(item.amountPaid || 0) >= item.total ? "Paid" : "Open balance", item.reversedAt ? item.reversalReason || "Reversed" : ""]),
      ...filteredPurchases.map((item) => [fmtDate(item.createdAt), "Purchase", item.invoiceNumber, suppliers.find((person) => person.id === item.supplierId)?.name || "Unspecified supplier", item.total, item.tax, item.amountPaid || 0, item.paymentMethod || "", item.reversedAt ? "Reversed" : Number(item.amountPaid || 0) >= item.total ? "Paid" : "Open balance", item.reversedAt ? item.reversalReason || "Reversed" : ""]),
      ...filteredPayments.map((item) => [fmtDate(item.createdAt), item.partyType === "customer" ? "Customer collection" : "Supplier payment", item.reference || item.id, item.partyType === "customer" ? customers.find((person) => person.id === item.partyId)?.name || "Customer" : suppliers.find((person) => person.id === item.partyId)?.name || "Supplier", item.amount, 0, item.amount, item.paymentMethod, "Posted", item.note || ""]),
      ...filteredExpenseHistory.map((item) => [item.date || fmtDate(item.createdAt), "Expense", item.id, `${item.merchant} · ${item.category}`, item.amount, 0, item.voided ? 0 : item.amount, item.paymentMethod || "", item.voided ? "Voided" : "Posted", item.voidReason || ""]),
      ...filteredSalesReturns.map((item) => [fmtDate(item.createdAt), "Customer return", item.invoiceNumber, customers.find((person) => person.id === item.customerId)?.name || "Walk-in customer", item.returnAmount, item.returnTaxAmount || 0, item.refundAmount, item.refundMethod, "Posted", item.reason]),
      ...filteredPurchaseReturns.map((item) => [fmtDate(item.createdAt), "Supplier return", item.invoiceNumber, suppliers.find((person) => person.id === item.supplierId)?.name || "Supplier", item.returnAmount, item.returnTaxAmount || 0, item.refundAmount, item.refundMethod, "Posted", item.reason]),
    ].sort((a, b) => String(b[0]).localeCompare(String(a[0])));

    return [
      { name: "Summary", columns: ["Metric", `Amount (${business.currency})`], rows: summaryRows },
      { name: "Tax summary", columns: ["Recorded tax item", `Amount (${business.currency})`], rows: taxRows },
      { name: "Transactions", columns: transactionColumns, rows: transactionRows },
      { name: "Expense categories", columns: ["Category", "Amount", "Records", "Share percent"], rows: expenseBreakdown.map((row) => [row.category, row.amount, row.count, Number(row.sharePercent.toFixed(2))]) },
      { name: "Product profitability", columns: ["Product", "Net units after returns", "Revenue excluding tax and invoice discounts", "COGS", "Gross profit"], rows: productPerformance.map((item) => [item.name, item.sold, item.revenue, item.cogs, item.profit]) },
      { name: "Inventory", columns: ["Product", "SKU", "Quantity", "Unit", "Average unit cost", "Selling price", "Stock value"], rows: products.map((item) => [item.name, item.sku, item.quantity, item.unit, item.costPrice, item.sellingPrice, item.quantity * item.costPrice]) },
      { name: "Receivables ageing", columns: ["Invoice", "Customer", "Invoice date", "Age days", "Bucket", "Outstanding"], rows: customerAging.rows.map((row) => [row.invoiceNumber, customerNames.get(row.partyId) || "Unknown customer", fmtDate(row.createdAt), row.ageDays, row.bucket, row.balance]) },
      { name: "Payables ageing", columns: ["Invoice", "Supplier", "Invoice date", "Age days", "Bucket", "Outstanding"], rows: supplierAging.rows.map((row) => [row.invoiceNumber, supplierNames.get(row.partyId) || "Unknown supplier", fmtDate(row.createdAt), row.ageDays, row.bucket, row.balance]) },
      { name: "Sales returns", columns: ["Date", "Invoice", "Return gross", "Net", "Tax", "Refund", "Credit note", "Reason"], rows: filteredSalesReturns.map((item) => [fmtDate(item.createdAt), item.invoiceNumber, item.returnAmount, item.returnNetAmount ?? item.returnAmount, item.returnTaxAmount || 0, item.refundAmount, item.creditNoteAmount, item.reason]) },
      { name: "Purchase returns", columns: ["Date", "Invoice", "Return gross", "Net", "Tax", "Refund", "Credit note", "Reason"], rows: filteredPurchaseReturns.map((item) => [fmtDate(item.createdAt), item.invoiceNumber, item.returnAmount, item.returnNetAmount ?? item.returnAmount, item.returnTaxAmount || 0, item.refundAmount, item.creditNoteAmount, item.reason]) },
    ];
  }, [summary, taxSummary, business.currency, filteredSales, filteredPurchases, filteredPayments, filteredExpenses, filteredExpenseHistory, filteredSalesReturns, filteredPurchaseReturns, customers, suppliers, expenseBreakdown, productPerformance, products, customerAging, supplierAging, customerNames, supplierNames]);

  const rangeLabel = from || to ? `${from || "Earliest"} to ${to || "Latest"}` : "All available history";
  const fileSuffix = (from || to ? `${from || "start"}_${to || "end"}` : "all-time").replace(/[^0-9a-z_-]/gi, "_");
  const downloadFile = (filename: string, content: string | Uint8Array, mimeType: string) => {
    // Copy binary exports into a fresh ArrayBuffer so Blob receives a safe
    // BlobPart under TypeScript 5 typed-array generics.
    const blobPart: BlobPart = typeof content === "string"
      ? content
      : (() => {
          // Use a real ArrayBuffer (not ArrayBufferLike) for TypeScript 5's BlobPart.
          const buffer = new ArrayBuffer(content.byteLength);
          new Uint8Array(buffer).set(content);
          return buffer;
        })();
    const blob = new Blob([blobPart], { type: typeof content === "string" ? `${mimeType};charset=utf-8` : mimeType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const exportCsv = () => {
    const sheet = exportSheets.find((item) => item.name === "Transactions");
    if (!sheet) return;
    downloadFile(`finai-transactions-${fileSuffix}.csv`, buildCsv(sheet.columns, sheet.rows), "text/csv");
    toast({ title: "CSV export prepared", description: "The filtered transaction register has been downloaded." });
  };
  const exportExcel = () => {
    downloadFile(`finai-financial-report-${fileSuffix}.xlsx`, buildXlsxWorkbook(exportSheets, `${business.name} financial report`), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    toast({ title: "Excel workbook prepared", description: "The multi-sheet .xlsx workbook has been downloaded." });
  };
  const exportPdf = () => {
    const printWindow = window.open("", "_blank");
    if (!printWindow) {
      toast({ variant: "destructive", title: "Print window blocked", description: "Allow pop-ups for this site, then use Print / PDF again." });
      return;
    }
    printWindow.document.open();
    printWindow.document.write(buildPrintableReportHtml(`${business.name} · Financial report`, rangeLabel, exportSheets));
    printWindow.document.close();
    printWindow.focus();
  };

  const resetRange = () => { setFrom(""); setTo(""); };

  return (
    <div className="space-y-6">
      <section className="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
        <div>
          <Badge variant="outline" className="mb-2"><BarChart3 className="mr-1 h-3 w-3" />Business intelligence</Badge>
          <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">Financial reports</h2>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
            A visual view of sales, operating expenses, profitability and stock position, calculated from your recorded transactions.
          </p>
        </div>
        <div className="flex flex-col items-stretch gap-2 xl:items-end">
          <div className="flex flex-wrap items-end gap-2 rounded-2xl border bg-card p-3">
            <div><label htmlFor="report-from" className="mb-1 block text-xs text-muted-foreground">From</label><Input id="report-from" type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} /></div>
            <div><label htmlFor="report-to" className="mb-1 block text-xs text-muted-foreground">To</label><Input id="report-to" type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} /></div>
            <Button variant="outline" className="h-10" onClick={resetRange}><RefreshCcw className="mr-2 h-4 w-4" />All time</Button>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={exportCsv}><Download className="mr-2 h-4 w-4" />CSV</Button>
            <Button variant="outline" size="sm" onClick={exportExcel}><FileSpreadsheet className="mr-2 h-4 w-4" />Excel workbook</Button>
            <Button size="sm" onClick={exportPdf}><Printer className="mr-2 h-4 w-4" />Print / PDF</Button>
          </div>
        </div>
      </section>

      <section aria-label="Financial report metrics" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-12">
        {reportCards.map(({ label, value, note, Icon, span }) => (
          <Card key={label} className={`overflow-hidden rounded-2xl border-border/80 ${span}`}>
            <CardContent className="flex min-h-32 items-start justify-between gap-3 p-5">
              <div className="min-w-0"><p className="text-sm text-muted-foreground">{label}</p><p className="mt-2 truncate text-2xl font-bold tracking-tight">{value}</p><p className="mt-2 text-xs text-muted-foreground">{note}</p></div>
              <span className="rounded-xl bg-primary/10 p-2.5 text-primary"><Icon className="h-5 w-5" /></span>
            </CardContent>
          </Card>
        ))}
      </section>

      <section aria-label="Tax and expense summaries" className="grid min-w-0 gap-4 xl:grid-cols-2">
        <Card className="rounded-2xl">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2"><div><CardTitle>Recorded tax summary</CardTitle><CardDescription>Output and input tax amounts stored on invoices, purchases and returns.</CardDescription></div><Badge variant="outline">Recorded data only</Badge></div>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl bg-muted/50 p-4"><p className="text-xs text-muted-foreground">Net output tax on sales</p><p className="mt-1 text-xl font-bold tabular-nums">{money(taxSummary.netOutputTax, currencySymbol)}</p><p className="mt-1 text-xs text-muted-foreground">{money(taxSummary.outputTax, currencySymbol)} billed · {money(taxSummary.outputTaxReversed, currencySymbol)} returned</p></div>
              <div className="rounded-xl bg-muted/50 p-4"><p className="text-xs text-muted-foreground">Net input tax on purchases</p><p className="mt-1 text-xl font-bold tabular-nums">{money(taxSummary.netInputTax, currencySymbol)}</p><p className="mt-1 text-xs text-muted-foreground">{money(taxSummary.inputTax, currencySymbol)} recorded · {money(taxSummary.inputTaxReversed, currencySymbol)} returned</p></div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3"><div><p className="text-sm font-semibold">Net recorded tax position</p><p className="text-xs text-muted-foreground">Output tax less input tax</p></div><p className={`text-xl font-bold tabular-nums ${taxSummary.netTaxPosition < 0 ? "text-emerald-600 dark:text-emerald-400" : ""}`}>{money(taxSummary.netTaxPosition, currencySymbol)}</p></div>
            <p className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3 text-xs leading-5 text-muted-foreground">This is a management summary of tax values entered in finAI. It does not determine tax eligibility, exemptions, filing periods or statutory liabilities. Verify figures and applicable rules before filing.</p>
          </CardContent>
        </Card>

        <Card className="rounded-2xl">
          <CardHeader><div className="flex items-center justify-between gap-3"><div><CardTitle>Expenses by category</CardTitle><CardDescription>Active recorded expenses for the selected period.</CardDescription></div><Tags className="h-5 w-5 text-muted-foreground" /></div></CardHeader>
          <CardContent className="space-y-4">
            {expenseBreakdown.length ? expenseBreakdown.slice(0, 7).map((row, index) => <div key={row.category} className="space-y-1.5"><div className="flex items-center justify-between gap-3 text-sm"><span className="truncate font-medium">{row.category}</span><span className="shrink-0 tabular-nums">{money(row.amount, currencySymbol)}</span></div><div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(1, row.sharePercent)}%`, opacity: 1 - index * 0.07 }} /></div><p className="text-[11px] text-muted-foreground">{row.count} record{row.count === 1 ? "" : "s"} · {row.sharePercent.toFixed(1)}% of spending</p></div>) : <div className="grid min-h-40 place-items-center rounded-xl border border-dashed text-sm text-muted-foreground">No active expenses in this reporting period.</div>}
          </CardContent>
        </Card>
      </section>

      <section aria-label="Receivables and payables ageing" className="grid min-w-0 gap-4 xl:grid-cols-2">
        <Card className="min-w-0 rounded-2xl">
          <CardHeader><div className="flex items-center justify-between gap-3"><div><CardTitle>Receivables ageing</CardTitle><CardDescription>Outstanding customer invoices at the report end date.</CardDescription></div><Badge variant="outline">{customerAging.rows.length} open</Badge></div></CardHeader>
          <CardContent className="space-y-3">
            <div className="grid grid-cols-4 gap-2">{Object.entries(customerAging.buckets).map(([bucket, amount]) => <div key={bucket} className="rounded-lg bg-muted/50 p-2"><p className="text-[11px] text-muted-foreground">{bucket} days</p><p className="mt-1 text-sm font-semibold tabular-nums">{money(amount, currencySymbol)}</p></div>)}</div>
            <div className="overflow-x-auto"><Table><TableHeader><TableRow><TableHead>Invoice</TableHead><TableHead>Customer</TableHead><TableHead>Age</TableHead><TableHead className="text-right">Balance</TableHead></TableRow></TableHeader><TableBody>{customerAging.rows.slice(0, 6).map((row) => <TableRow key={row.invoiceId}><TableCell className="font-medium">{row.invoiceNumber}</TableCell><TableCell>{customerNames.get(row.partyId) || "Unknown"}</TableCell><TableCell>{row.ageDays}d</TableCell><TableCell className="text-right tabular-nums">{money(row.balance, currencySymbol)}</TableCell></TableRow>)}{!customerAging.rows.length && <TableRow><TableCell colSpan={4} className="h-16 text-center text-muted-foreground">No outstanding customer invoices.</TableCell></TableRow>}</TableBody></Table></div>
          </CardContent>
        </Card>
        <Card className="min-w-0 rounded-2xl">
          <CardHeader><div className="flex items-center justify-between gap-3"><div><CardTitle>Payables ageing</CardTitle><CardDescription>Outstanding supplier invoices at the report end date.</CardDescription></div><Badge variant="outline">{supplierAging.rows.length} open</Badge></div></CardHeader>
          <CardContent className="space-y-3">
            <div className="grid grid-cols-4 gap-2">{Object.entries(supplierAging.buckets).map(([bucket, amount]) => <div key={bucket} className="rounded-lg bg-muted/50 p-2"><p className="text-[11px] text-muted-foreground">{bucket} days</p><p className="mt-1 text-sm font-semibold tabular-nums">{money(amount, currencySymbol)}</p></div>)}</div>
            <div className="overflow-x-auto"><Table><TableHeader><TableRow><TableHead>Invoice</TableHead><TableHead>Supplier</TableHead><TableHead>Age</TableHead><TableHead className="text-right">Balance</TableHead></TableRow></TableHeader><TableBody>{supplierAging.rows.slice(0, 6).map((row) => <TableRow key={row.invoiceId}><TableCell className="font-medium">{row.invoiceNumber}</TableCell><TableCell>{supplierNames.get(row.partyId) || "Unknown"}</TableCell><TableCell>{row.ageDays}d</TableCell><TableCell className="text-right tabular-nums">{money(row.balance, currencySymbol)}</TableCell></TableRow>)}{!supplierAging.rows.length && <TableRow><TableCell colSpan={4} className="h-16 text-center text-muted-foreground">No outstanding supplier invoices.</TableCell></TableRow>}</TableBody></Table></div>
          </CardContent>
        </Card>
      </section>
      <p className="-mt-3 text-xs text-muted-foreground">Ageing buckets are calculated from invoice dates because contractual due dates are not currently stored.</p>

      <section className="grid min-w-0 gap-4 lg:grid-cols-12">
        <Card className="min-w-0 rounded-2xl lg:col-span-7">
          <CardHeader><CardTitle>Sales and gross profit trend</CardTitle><CardDescription>{trend.length > 0 ? "Daily or monthly totals for the selected reporting period." : "Trend lines will appear after sales are recorded."}</CardDescription></CardHeader>
          <CardContent>
            <div className="h-[300px] w-full">
              {trend.length ? (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={trend} margin={{ top: 8, right: 12, bottom: 4, left: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
                    <XAxis dataKey="label" tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} />
                    <YAxis tickLine={false} axisLine={false} width={70} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} tickFormatter={(value) => `${currencySymbol}${Number(value) >= 1000 ? `${(Number(value) / 1000).toFixed(0)}k` : value}`} />
                    <Tooltip formatter={(value) => money(Number(value), currencySymbol)} contentStyle={{ borderRadius: 12, border: "1px solid hsl(var(--border))", background: "hsl(var(--card))" }} />
                    <Legend />
                    <Line type="monotone" dataKey="revenue" name="Net sales" stroke={palette[0]} strokeWidth={2.5} dot={{ r: 3 }} activeDot={{ r: 5 }} />
                    <Line type="monotone" dataKey="grossProfit" name="Gross profit" stroke={palette[1]} strokeWidth={2.5} dot={{ r: 3 }} activeDot={{ r: 5 }} />
                  </LineChart>
                </ResponsiveContainer>
              ) : <div className="grid h-full place-items-center rounded-xl border border-dashed text-sm text-muted-foreground">No sales in this date range yet.</div>}
            </div>
          </CardContent>
        </Card>

        <Card className="min-w-0 rounded-2xl lg:col-span-5">
          <CardHeader><CardTitle>Sales by payment method</CardTitle><CardDescription>Gross recorded sales grouped by tender type.</CardDescription></CardHeader>
          <CardContent>
            <div className="h-[300px] w-full">
              {paymentMix.length ? (
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie data={paymentMix} dataKey="value" nameKey="name" innerRadius={66} outerRadius={100} paddingAngle={3} strokeWidth={2} stroke="hsl(var(--card))">
                      {paymentMix.map((entry, index) => <Cell key={entry.name} fill={palette[index % palette.length]} />)}
                    </Pie>
                    <Tooltip formatter={(value) => money(Number(value), currencySymbol)} contentStyle={{ borderRadius: 12, border: "1px solid hsl(var(--border))", background: "hsl(var(--card))" }} />
                    <Legend verticalAlign="bottom" height={32} />
                  </PieChart>
                </ResponsiveContainer>
              ) : <div className="grid h-full place-items-center rounded-xl border border-dashed text-sm text-muted-foreground">Payment mix will appear after the first sale.</div>}
            </div>
          </CardContent>
        </Card>

        <Card className="min-w-0 rounded-2xl lg:col-span-7">
          <CardHeader><CardTitle>Top product profitability</CardTitle><CardDescription>Net product revenue after invoice discounts and customer returns, less historical cost of goods.</CardDescription></CardHeader>
          <CardContent>
            <p className="mb-3 text-xs text-muted-foreground">Invoice discounts are allocated proportionally to product lines. Returns are valued against cumulative quantities returned on the original invoice. Legacy sales without a saved unit-cost snapshot use the current average product cost.</p>
            <div className="h-[300px] w-full">
              {topProducts.length ? (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={topProducts} layout="vertical" margin={{ top: 4, right: 18, bottom: 4, left: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="hsl(var(--border))" />
                    <XAxis type="number" tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} tickFormatter={(value) => `${currencySymbol}${Number(value) >= 1000 ? `${(Number(value) / 1000).toFixed(0)}k` : value}`} />
                    <YAxis type="category" dataKey="name" width={112} tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} />
                    <Tooltip formatter={(value) => money(Number(value), currencySymbol)} contentStyle={{ borderRadius: 12, border: "1px solid hsl(var(--border))", background: "hsl(var(--card))" }} />
                    <Legend />
                    <Bar dataKey="revenue" name="Revenue" fill={palette[0]} radius={[0, 5, 5, 0]} />
                    <Bar dataKey="profit" name="Gross profit" fill={palette[1]} radius={[0, 5, 5, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              ) : <div className="grid h-full place-items-center rounded-xl border border-dashed text-sm text-muted-foreground">Product performance will appear after recorded sales.</div>}
            </div>
          </CardContent>
        </Card>

        <Card className="min-w-0 rounded-2xl lg:col-span-5">
          <CardHeader><CardTitle>Inventory health</CardTitle><CardDescription>Active products by their current stock status.</CardDescription></CardHeader>
          <CardContent>
            <div className="h-[300px] w-full">
              {stockHealth.length ? (
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie data={stockHealth} dataKey="value" nameKey="name" innerRadius={66} outerRadius={100} paddingAngle={3} strokeWidth={2} stroke="hsl(var(--card))">
                      {stockHealth.map((entry, index) => <Cell key={entry.name} fill={entry.name === "Healthy" ? palette[1] : entry.name === "Reorder" ? palette[2] : "hsl(var(--destructive))"} />)}
                    </Pie>
                    <Tooltip formatter={(value) => `${Number(value)} product${Number(value) === 1 ? "" : "s"}`} contentStyle={{ borderRadius: 12, border: "1px solid hsl(var(--border))", background: "hsl(var(--card))" }} />
                    <Legend verticalAlign="bottom" height={32} />
                  </PieChart>
                </ResponsiveContainer>
              ) : <div className="grid h-full place-items-center rounded-xl border border-dashed text-sm text-muted-foreground">Add active products to see stock health.</div>}
            </div>
          </CardContent>
        </Card>
      </section>

      <Card className="rounded-2xl">
        <CardHeader><CardTitle>Profit bridge</CardTitle><CardDescription>How recorded sales translate into gross and operating profit after returns.</CardDescription></CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="flex justify-between gap-3"><span>Gross sales</span><span className="font-medium tabular-nums">{money(summary.grossSales, currencySymbol)}</span></div>
          <div className="flex justify-between gap-3"><span>Less: VAT / tax</span><span className="font-medium tabular-nums">−{money(summary.salesTax, currencySymbol)}</span></div>
          <div className="flex justify-between gap-3"><span>Net sales</span><span className="font-medium tabular-nums">{money(summary.netSales, currencySymbol)}</span></div>
          <div className="flex justify-between gap-3"><span>Less: cost of goods sold</span><span className="font-medium tabular-nums">−{money(summary.cogs, currencySymbol)}</span></div>
          <Separator />
          <div className="flex justify-between gap-3 text-lg font-bold"><span>Gross profit</span><span className="tabular-nums">{money(summary.grossProfit, currencySymbol)}</span></div>
          <div className="flex justify-between gap-3"><span>Less: operating expenses</span><span className="font-medium tabular-nums">−{money(summary.operatingExpenses, currencySymbol)}</span></div>
          <Separator />
          <div className="flex justify-between gap-3 text-lg font-bold"><span>Operating profit</span><span className="tabular-nums">{money(summary.operatingProfit, currencySymbol)}</span></div>
        </CardContent>
      </Card>

      <Card className="rounded-2xl">
        <CardHeader><div className="flex items-center justify-between gap-3"><div><CardTitle>Product profitability</CardTitle><CardDescription>Product-level results for this reporting period. Exports include all matching products, not only the visible page.</CardDescription></div><Badge variant="outline">{productPerformance.length} products</Badge></div></CardHeader>
        <CardContent className="space-y-4">
          <DataListToolbar value={productQuery} onChange={(value) => { setProductQuery(value); productPagination.resetPage(); }} placeholder="Search profitable products…" resultCount={filteredProductPerformance.length} resultLabel="products" />
          <div className="hidden overflow-x-auto rounded-xl border md:block">
            <Table><TableHeader><TableRow><TableHead>Product</TableHead><TableHead className="text-right">Net units</TableHead><TableHead className="text-right">Revenue</TableHead><TableHead className="text-right">COGS</TableHead><TableHead className="text-right">Gross profit</TableHead></TableRow></TableHeader>
              <TableBody>{productPagination.pageItems.length ? productPagination.pageItems.map((product) => (
                <TableRow key={product.id}><TableCell className="font-medium">{product.name}</TableCell><TableCell className="text-right tabular-nums">{product.sold}</TableCell><TableCell className="text-right tabular-nums">{money(product.revenue, currencySymbol)}</TableCell><TableCell className="text-right tabular-nums">{money(product.cogs, currencySymbol)}</TableCell><TableCell className="text-right font-semibold tabular-nums">{money(product.profit, currencySymbol)}</TableCell></TableRow>
              )) : <TableRow><TableCell colSpan={5} className="h-20 text-center text-muted-foreground">No product sales match this search and reporting period.</TableCell></TableRow>}</TableBody>
            </Table>
          </div>
          <div className="grid gap-2 md:hidden">{productPagination.pageItems.map((product) => <article key={product.id} className="rounded-xl border p-3"><div className="flex items-start justify-between gap-3"><p className="font-semibold">{product.name}</p><p className="shrink-0 font-semibold tabular-nums">{money(product.profit, currencySymbol)}</p></div><div className="mt-2 grid grid-cols-3 gap-2 text-xs"><div><p className="text-muted-foreground">Net units</p><p className="font-medium tabular-nums">{product.sold}</p></div><div><p className="text-muted-foreground">Revenue</p><p className="font-medium tabular-nums">{money(product.revenue, currencySymbol)}</p></div><div><p className="text-muted-foreground">COGS</p><p className="font-medium tabular-nums">{money(product.cogs, currencySymbol)}</p></div></div></article>)}{!productPagination.pageItems.length && <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">No products match this search.</p>}</div>
          <DataListPagination {...productPagination} onPageChange={productPagination.setPage} onPageSizeChange={productPagination.setPageSize} label="products" />
        </CardContent>
      </Card>

      <Card className="rounded-2xl">
        <CardHeader><CardTitle>Inventory valuation</CardTitle><CardDescription>Current active product balances are shown regardless of the selected transaction date range.</CardDescription></CardHeader>
        <CardContent className="space-y-4">
          <DataListToolbar value={inventoryQuery} onChange={(value) => { setInventoryQuery(value); inventoryPagination.resetPage(); }} placeholder="Search product, SKU or category…" resultCount={filteredInventory.length} resultLabel="products" />
          <div className="hidden overflow-x-auto rounded-xl border md:block">
            <Table><TableHeader><TableRow><TableHead>Product</TableHead><TableHead>Qty</TableHead><TableHead>Unit cost</TableHead><TableHead className="text-right">Value</TableHead></TableRow></TableHeader>
              <TableBody>{inventoryPagination.pageItems.length ? inventoryPagination.pageItems.map((product) => (
                <TableRow key={product.id}><TableCell className="font-medium">{product.name}</TableCell><TableCell>{product.quantity} {product.unit}</TableCell><TableCell>{unitMoney(product.costPrice, currencySymbol)}</TableCell><TableCell className="text-right tabular-nums">{money(product.quantity * product.costPrice, currencySymbol)}</TableCell></TableRow>
              )) : <TableRow><TableCell colSpan={4} className="h-20 text-center text-muted-foreground">No products match this search.</TableCell></TableRow>}</TableBody>
            </Table>
          </div>
          <div className="grid gap-2 md:hidden">{inventoryPagination.pageItems.map((product) => <article key={product.id} className="rounded-xl border p-3"><p className="font-semibold">{product.name}</p><div className="mt-2 grid grid-cols-3 gap-2 text-xs"><div><p className="text-muted-foreground">Quantity</p><p className="font-medium">{product.quantity} {product.unit}</p></div><div><p className="text-muted-foreground">Avg. cost</p><p className="font-medium tabular-nums">{unitMoney(product.costPrice, currencySymbol)}</p></div><div><p className="text-muted-foreground">Stock value</p><p className="font-semibold tabular-nums">{money(product.quantity * product.costPrice, currencySymbol)}</p></div></div></article>)}{!inventoryPagination.pageItems.length && <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">No products match this search.</p>}</div>
          <DataListPagination {...inventoryPagination} onPageChange={inventoryPagination.setPage} onPageSizeChange={inventoryPagination.setPageSize} label="products" />
        </CardContent>
      </Card>
    </div>
  );
}
