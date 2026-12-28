"use client";

import { useDeferredValue, useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { useInventory } from "@/context/inventory-context";
import { DataListPagination, DataListToolbar } from "@/components/inventory/data-list-controls";
import { usePaginatedList } from "@/hooks/use-paginated-list";

export default function ContactsView() {
  const { suppliers, customers, addSupplier, addCustomer } = useInventory();
  const [tab, setTab] = useState<"suppliers" | "customers">("suppliers");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const rows = tab === "suppliers" ? suppliers : customers;
  const filteredRows = useMemo(() => {
    const needle = deferredQuery.trim().toLocaleLowerCase();
    return rows
      .filter((row) => !needle || `${row.name} ${row.phone ?? ""} ${row.email ?? ""}`.toLocaleLowerCase().includes(needle))
      .sort((first, second) => first.name.localeCompare(second.name));
  }, [rows, deferredQuery]);
  const pagination = usePaginatedList(filteredRows, 10);

  const submit = async () => {
    if (!name.trim()) return;
    if (tab === "suppliers") await addSupplier({ name: name.trim(), phone: phone.trim() || undefined, email: email.trim() || undefined, balance: 0 });
    else await addCustomer({ name: name.trim(), phone: phone.trim() || undefined, email: email.trim() || undefined, balance: 0 });
    setName(""); setPhone(""); setEmail("");
  };

  const changeTab = (next: "suppliers" | "customers") => {
    setTab(next); setQuery(""); pagination.resetPage();
  };

  return <div className="grid gap-5 lg:grid-cols-[minmax(280px,340px)_minmax(0,1fr)]">
    <Card className="h-fit rounded-2xl">
      <CardHeader><CardTitle>Add {tab === "suppliers" ? "supplier" : "customer"}</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-2" role="group" aria-label="Contact type">
          <Button type="button" variant={tab === "suppliers" ? "default" : "outline"} aria-pressed={tab === "suppliers"} onClick={() => changeTab("suppliers")}>Suppliers</Button>
          <Button type="button" variant={tab === "customers" ? "default" : "outline"} aria-pressed={tab === "customers"} onClick={() => changeTab("customers")}>Customers</Button>
        </div>
        <div className="space-y-2"><Label htmlFor="contact-name">Name</Label><Input id="contact-name" autoComplete="organization" value={name} onChange={(event) => setName(event.target.value)} placeholder="Business or person" /></div>
        <div className="space-y-2"><Label htmlFor="contact-phone">Phone</Label><Input id="contact-phone" type="tel" autoComplete="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="07xx xxx xxx" /></div>
        <div className="space-y-2"><Label htmlFor="contact-email">Email</Label><Input id="contact-email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="name@example.com" /></div>
        <Button className="w-full" onClick={() => void submit()} disabled={!name.trim()}>Add {tab === "suppliers" ? "supplier" : "customer"}</Button>
      </CardContent>
    </Card>

    <Card className="min-w-0 rounded-2xl">
      <CardHeader><CardTitle>{tab === "suppliers" ? "Suppliers" : "Customers"}</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        <DataListToolbar value={query} onChange={(value) => { setQuery(value); pagination.resetPage(); }} placeholder={`Search ${tab} by name, phone or email…`} resultCount={filteredRows.length} resultLabel={tab} />
        <div className="grid gap-3 sm:grid-cols-2">
          {pagination.pageItems.map((row) => <article key={row.id} className="min-w-0 rounded-xl border p-4 transition-colors hover:bg-muted/30">
            <div className="flex items-start justify-between gap-3"><h3 className="break-words font-semibold">{row.name}</h3><Badge variant="outline">{tab === "suppliers" ? "Supplier" : "Customer"}</Badge></div>
            <div className="mt-2 space-y-1 text-sm text-muted-foreground"><p>{row.phone || "No phone recorded"}</p><p className="break-all">{row.email || "No email recorded"}</p></div>
          </article>)}
        </div>
        {!pagination.pageItems.length && <p className="rounded-xl border border-dashed px-4 py-12 text-center text-sm text-muted-foreground">{rows.length ? `No ${tab} match your search.` : `No ${tab} yet.`}</p>}
        <DataListPagination {...pagination} onPageChange={pagination.setPage} onPageSizeChange={pagination.setPageSize} label={tab} />
      </CardContent>
    </Card>
  </div>;
}
