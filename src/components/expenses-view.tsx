"use client";

import React, { useDeferredValue, useMemo, useState } from "react";
import { useApp } from "@/context/app-context";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DataListPagination, DataListToolbar } from "@/components/inventory/data-list-controls";
import { usePaginatedList } from "@/hooks/use-paginated-list";
import { ArrowUpDown, MoreHorizontal, Pencil, Plus, ScanLine, Trash2 } from "lucide-react";
import { Expense, CURRENCY_SYMBOLS } from "@/types";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";

type SortKey = keyof Expense;

export default function ExpensesView() {
  const {
    expenses,
    setOpenAddExpense,
    setExpenseToEdit,
    deleteExpense,
    setOpenScanReceipt,
    currency,
    loading,
  } = useApp();
  const { toast } = useToast();
  const [sortKey, setSortKey] = useState<SortKey>("date");
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">("desc");
  const [expenseToDelete, setExpenseToDelete] = useState<Expense | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const deferredQuery = useDeferredValue(query);
  const currencySymbol = CURRENCY_SYMBOLS[currency];

  const sortedExpenses = useMemo(() => {
    const sorted = expenses.filter((expense) => expense.voided !== true).sort((a, b) => {
      const aValue = a[sortKey];
      const bValue = b[sortKey];
      if (sortKey === "date") return new Date(String(aValue)).getTime() - new Date(String(bValue)).getTime();
      if (typeof aValue === "string" && typeof bValue === "string") return aValue.localeCompare(bValue);
      if (typeof aValue === "number" && typeof bValue === "number") return aValue - bValue;
      return 0;
    });
    return sortOrder === "desc" ? sorted.reverse() : sorted;
  }, [expenses, sortKey, sortOrder]);

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setSortOrder((current) => current === "asc" ? "desc" : "asc");
    else { setSortKey(key); setSortOrder("asc"); }
  };

  const handleAdd = () => {
    setExpenseToEdit(null);
    setOpenAddExpense(true);
  };

  const handleDeleteConfirm = async () => {
    if (!expenseToDelete || deleting) return;
    setDeleting(true);
    try {
      await deleteExpense(expenseToDelete.id);
      setExpenseToDelete(null);
    } catch (error) {
      toast({ variant: "destructive", title: "Expense was not removed", description: error instanceof Error ? error.message : "Check your connection and try again." });
    } finally {
      setDeleting(false);
    }
  };

  const SortableHeader = ({ sortKeyName, children }: { sortKeyName: SortKey; children: React.ReactNode }) => (
    <TableHead>
      <Button variant="ghost" onClick={() => handleSort(sortKeyName)} className="px-2">
        {children}<ArrowUpDown className="ml-2 h-4 w-4" />
      </Button>
    </TableHead>
  );

  const filteredExpenses = useMemo(() => {
    const needle = deferredQuery.trim().toLocaleLowerCase();
    return sortedExpenses.filter((expense) => {
      const searchable = `${expense.merchant} ${expense.category} ${expense.paymentMethod ?? ""} ${expense.voidReason ?? ""}`.toLocaleLowerCase();
      return (!needle || searchable.includes(needle)) && (categoryFilter === "all" || expense.category === categoryFilter);
    });
  }, [sortedExpenses, deferredQuery, categoryFilter]);
  const categories = useMemo(() => [...new Set(expenses.filter((expense) => expense.voided !== true).map((expense) => expense.category).filter(Boolean))].sort(), [expenses]);
  const pagination = usePaginatedList(filteredExpenses, 10);
  const totalExpenses = sortedExpenses.reduce((sum, expense) => sum + Number(expense.amount || 0), 0);

  return (
    <div className="space-y-5">
      <section className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[.16em] text-primary">Operating costs</p>
          <h2 className="mt-1 text-2xl font-bold tracking-tight sm:text-3xl">Expenses</h2>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">Record business spending and keep operating costs visible in your financial reports.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setOpenScanReceipt(true)}><ScanLine className="mr-2 h-4 w-4" />Scan receipt</Button>
          <Button onClick={handleAdd}><Plus className="mr-2 h-4 w-4" />Add expense</Button>
        </div>
      </section>

      <Card className="rounded-2xl">
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <div><CardTitle>Recorded expenses</CardTitle><p className="mt-1 text-sm text-muted-foreground">{sortedExpenses.length} active record{sortedExpenses.length === 1 ? "" : "s"}</p></div>
          <div className="text-right"><p className="text-xs text-muted-foreground">All-time recorded spend</p><p className="text-xl font-bold tabular-nums">{currencySymbol}{totalExpenses.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p></div>
        </CardHeader>
        <CardContent className="space-y-4">
          <DataListToolbar value={query} onChange={(value) => { setQuery(value); pagination.resetPage(); }} placeholder="Search merchant, category or payment method…" resultCount={filteredExpenses.length} resultLabel="expenses"
            filters={<Select value={categoryFilter} onValueChange={(value) => { setCategoryFilter(value); pagination.resetPage(); }}><SelectTrigger aria-label="Filter expenses by category" className="h-11 w-full sm:w-48"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All categories</SelectItem>{categories.map((category) => <SelectItem key={category} value={category}>{category}</SelectItem>)}</SelectContent></Select>} />
          <div className="hidden overflow-x-auto rounded-xl border md:block">
            <Table>
              <TableHeader><TableRow>
                <SortableHeader sortKeyName="merchant">Merchant</SortableHeader>
                <SortableHeader sortKeyName="category">Category</SortableHeader>
                <SortableHeader sortKeyName="date">Date</SortableHeader>
                <SortableHeader sortKeyName="amount">Amount</SortableHeader>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {pagination.pageItems.length > 0 ? pagination.pageItems.map((expense) => (
                  <TableRow key={expense.id}>
                    <TableCell className="font-medium">{expense.merchant}</TableCell>
                    <TableCell><Badge variant="outline">{expense.category}</Badge></TableCell>
                    <TableCell>{new Date(expense.date).toLocaleDateString()}</TableCell>
                    <TableCell className="tabular-nums">{currencySymbol}{expense.amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</TableCell>
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" className="h-11 w-11 p-0" aria-label={`Actions for ${expense.merchant}`}><MoreHorizontal className="h-4 w-4" /></Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onClick={() => { setExpenseToEdit(expense); setOpenAddExpense(true); }}><Pencil className="mr-2 h-4 w-4" />Edit</DropdownMenuItem>
                          <DropdownMenuItem onClick={() => setExpenseToDelete(expense)} className="text-destructive focus:text-destructive"><Trash2 className="mr-2 h-4 w-4" />Remove</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                )) : (
                  <TableRow><TableCell colSpan={5} className="h-28 text-center text-muted-foreground">
                    {loading ? "Loading expense records…" : expenses.length ? "No expenses match these filters." : "No expenses found. Add an expense or scan a receipt to get started."}
                  </TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          <div className="grid gap-3 md:hidden">
            {pagination.pageItems.map((expense) => <article key={expense.id} className="rounded-xl border p-4">
              <div className="flex items-start justify-between gap-3"><div className="min-w-0"><h3 className="break-words font-semibold">{expense.merchant}</h3><p className="mt-1 text-sm text-muted-foreground">{expense.category} · {new Date(expense.date).toLocaleDateString()}</p></div><DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label={`Actions for ${expense.merchant}`}><MoreHorizontal className="h-4 w-4" /></Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem onClick={() => { setExpenseToEdit(expense); setOpenAddExpense(true); }}><Pencil className="mr-2 h-4 w-4" />Edit</DropdownMenuItem><DropdownMenuItem onClick={() => setExpenseToDelete(expense)} className="text-destructive focus:text-destructive"><Trash2 className="mr-2 h-4 w-4" />Remove</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div>
              <div className="mt-3 flex items-center justify-between gap-3"><Badge variant="outline">{expense.paymentMethod || "Unspecified"}</Badge><p className="text-lg font-bold tabular-nums">{currencySymbol}{expense.amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p></div>
            </article>)}
            {!pagination.pageItems.length && <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">{expenses.length ? "No expenses match these filters." : "No expense records yet."}</p>}
          </div>
          <DataListPagination {...pagination} onPageChange={pagination.setPage} onPageSizeChange={pagination.setPageSize} label="expenses" />
        </CardContent>
      </Card>

      <AlertDialog open={!!expenseToDelete} onOpenChange={(open) => !open && !deleting && setExpenseToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this expense?</AlertDialogTitle>
            <AlertDialogDescription>This removes it from active spending. Cloud records are retained as voided, and any linked cashbook posting is reversed. Local-only records are removed from this browser.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={(event) => { event.preventDefault(); void handleDeleteConfirm(); }} disabled={deleting}>{deleting ? "Removing…" : "Remove expense"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
