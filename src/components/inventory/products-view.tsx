"use client";

import { useDeferredValue, useMemo, useRef, useState } from "react";
import { useInventory } from "@/context/inventory-context";
import type { Product } from "@/types";
import { isFractionalUnit } from "@/lib/inventory-costing.mjs";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MoreHorizontal, Pencil, Trash2, Plus } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { DataListPagination, DataListToolbar } from "@/components/inventory/data-list-controls";
import { usePaginatedList } from "@/hooks/use-paginated-list";

function productStatus(product: Product): "out" | "low" | "healthy" {
  if (product.quantity <= 0) return "out";
  if (product.quantity <= product.reorderLevel) return "low";
  return "healthy";
}

export default function ProductsView() {
  const { products, categories, movements, currencySymbol, addProduct, updateProduct, deleteProduct } = useInventory();
  const { toast } = useToast();
  const createRequestRef = useRef<{ fingerprint: string; id: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [stockFilter, setStockFilter] = useState("all");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [name, setName] = useState("");
  const [sku, setSku] = useState("");
  const [barcode, setBarcode] = useState("");
  const [category, setCategory] = useState(categories[0] ?? "General");
  const [unit, setUnit] = useState<Product["unit"]>("pcs");
  const [cost, setCost] = useState("0");
  const [price, setPrice] = useState("0");
  const [qty, setQty] = useState("0");
  const [reorder, setReorder] = useState("5");
  const deferredQuery = useDeferredValue(query);

  const costLocked = !!editing && (!!editing.lastStockMovementId || editing.quantity > 0 || movements.some((movement) => movement.productId === editing.id));
  const filtered = useMemo(() => {
    const needle = deferredQuery.trim().toLocaleLowerCase();
    return products
      .filter((product) => {
        const textMatches = !needle || `${product.name} ${product.sku} ${product.barcode ?? ""} ${product.category}`.toLocaleLowerCase().includes(needle);
        const categoryMatches = categoryFilter === "all" || product.category === categoryFilter;
        const stockMatches = stockFilter === "all" || productStatus(product) === stockFilter;
        return textMatches && categoryMatches && stockMatches;
      })
      .sort((first, second) => first.name.localeCompare(second.name));
  }, [products, deferredQuery, categoryFilter, stockFilter]);
  const pagination = usePaginatedList(filtered, 10);

  const reset = () => {
    setEditing(null); setName(""); setSku(""); setBarcode(""); setCategory(categories[0] ?? "General");
    setUnit("pcs"); setCost("0"); setPrice("0"); setQty("0"); setReorder("5");
  };
  const edit = (product: Product) => {
    createRequestRef.current = null; setEditing(product); setName(product.name); setSku(product.sku);
    setBarcode(product.barcode ?? ""); setCategory(product.category); setUnit(product.unit);
    setCost(String(product.costPrice)); setPrice(String(product.sellingPrice)); setQty(String(product.quantity));
    setReorder(String(product.reorderLevel)); setOpen(true);
  };
  const save = async () => {
    if (saving) return;
    const numbers = [cost, price, qty, reorder].map((value) => value.trim() === "" ? NaN : Number(value));
    if (!name.trim() || !sku.trim()) {
      toast({ variant: "destructive", title: "Required fields missing", description: "Enter both a product name and SKU." }); return;
    }
    if (numbers.some((value) => !Number.isFinite(value) || value < 0)) {
      toast({ variant: "destructive", title: "Check numeric values", description: "Cost, selling price, stock and reorder level must be valid non-negative numbers." }); return;
    }
    const payload = { name: name.trim(), sku: sku.trim(), barcode: barcode.trim() || undefined, category, unit, costPrice: numbers[0], sellingPrice: numbers[1], quantity: numbers[2], reorderLevel: numbers[3] };
    setSaving(true);
    try {
      if (editing) await updateProduct({ ...editing, ...payload });
      else {
        const fingerprint = JSON.stringify(payload);
        if (!createRequestRef.current || createRequestRef.current.fingerprint !== fingerprint) createRequestRef.current = { fingerprint, id: crypto.randomUUID() };
        await addProduct({ ...payload, id: createRequestRef.current.id, isActive: true });
        createRequestRef.current = null;
      }
      setOpen(false); reset();
    } catch (error) {
      toast({ variant: "destructive", title: "Product was not saved", description: error instanceof Error ? error.message : "Please retry and check your connection." });
    } finally { setSaving(false); }
  };
  const remove = async (product: Product) => {
    try { await deleteProduct(product.id); }
    catch (error) { toast({ variant: "destructive", title: "Product could not be removed", description: error instanceof Error ? error.message : "Please retry." }); }
  };
  const renderStatus = (product: Product) => {
    const status = productStatus(product);
    return <Badge variant={status === "out" ? "destructive" : status === "low" ? "secondary" : "outline"}>{status === "out" ? "Out of stock" : status === "low" ? "Low stock" : "In stock"}</Badge>;
  };
  const renderActions = (product: Product) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon" aria-label={`Actions for ${product.name}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => edit(product)}><Pencil className="mr-2 h-4 w-4" />Edit</DropdownMenuItem>
        <DropdownMenuItem className="text-destructive" onClick={() => void remove(product)}><Trash2 className="mr-2 h-4 w-4" />Remove / archive</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return <>
    <Card className="rounded-2xl">
      <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <CardTitle>Products</CardTitle>
        <Button className="w-full sm:w-auto" onClick={() => { reset(); setOpen(true); }}><Plus className="mr-2 h-4 w-4" />Add product</Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <DataListToolbar value={query} onChange={(value) => { setQuery(value); pagination.resetPage(); }} placeholder="Search product, SKU, barcode or category…" resultCount={filtered.length} resultLabel="products"
          filters={<div className="grid grid-cols-2 gap-2 sm:flex"><Select value={categoryFilter} onValueChange={(value) => { setCategoryFilter(value); pagination.resetPage(); }}><SelectTrigger aria-label="Filter products by category" className="h-11 min-w-0 sm:w-40"><SelectValue placeholder="All categories" /></SelectTrigger><SelectContent><SelectItem value="all">All categories</SelectItem>{categories.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent></Select><Select value={stockFilter} onValueChange={(value) => { setStockFilter(value); pagination.resetPage(); }}><SelectTrigger aria-label="Filter products by stock status" className="h-11 min-w-0 sm:w-40"><SelectValue placeholder="All stock" /></SelectTrigger><SelectContent><SelectItem value="all">All stock</SelectItem><SelectItem value="healthy">In stock</SelectItem><SelectItem value="low">Low stock</SelectItem><SelectItem value="out">Out of stock</SelectItem></SelectContent></Select></div>} />

        <div className="hidden overflow-x-auto rounded-xl border md:block">
          <Table><TableHeader><TableRow><TableHead>Product</TableHead><TableHead>SKU</TableHead><TableHead>Category</TableHead><TableHead>Stock</TableHead><TableHead>Unit price</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader>
            <TableBody>{pagination.pageItems.length ? pagination.pageItems.map((product) => <TableRow key={product.id} className="h-14"><TableCell className="font-semibold">{product.name}</TableCell><TableCell className="font-mono text-sm">{product.sku}</TableCell><TableCell>{product.category}</TableCell><TableCell className="tabular-nums">{product.quantity} {product.unit}</TableCell><TableCell className="tabular-nums">{currencySymbol}{product.sellingPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}</TableCell><TableCell>{renderStatus(product)}</TableCell><TableCell className="text-right">{renderActions(product)}</TableCell></TableRow>) : <TableRow><TableCell colSpan={7} className="h-24 text-center text-muted-foreground">{products.length ? "No products match these filters." : "No products yet. Add your first product."}</TableCell></TableRow>}</TableBody>
          </Table>
        </div>

        <div className="grid gap-3 md:hidden">
          {pagination.pageItems.map((product) => <article key={product.id} className="rounded-xl border p-4">
            <div className="flex items-start justify-between gap-3"><div className="min-w-0"><h3 className="break-words font-semibold">{product.name}</h3><p className="mt-1 text-sm text-muted-foreground">{product.sku} · {product.category}</p></div>{renderActions(product)}</div>
            <div className="mt-3 grid grid-cols-2 gap-3"><div><p className="text-sm text-muted-foreground">Available</p><p className="font-semibold tabular-nums">{product.quantity} {product.unit}</p></div><div><p className="text-sm text-muted-foreground">Selling price</p><p className="font-semibold tabular-nums">{currencySymbol}{product.sellingPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}</p></div></div>
            <div className="mt-3">{renderStatus(product)}</div>
          </article>)}
          {!pagination.pageItems.length && <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">{products.length ? "No products match these filters." : "No products yet. Add your first product."}</p>}
        </div>

        <DataListPagination {...pagination} onPageChange={pagination.setPage} onPageSizeChange={pagination.setPageSize} label="products" />
      </CardContent>
    </Card>

    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader><DialogTitle>{editing ? "Edit product" : "Add product"}</DialogTitle></DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2"><Label htmlFor="product-name">Name</Label><Input id="product-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Product name" /></div>
          <div className="space-y-2"><Label htmlFor="product-sku">SKU</Label><Input id="product-sku" value={sku} onChange={(event) => setSku(event.target.value)} placeholder="SKU-001" /></div>
          <div className="space-y-2"><Label htmlFor="product-barcode">Barcode</Label><Input id="product-barcode" value={barcode} onChange={(event) => setBarcode(event.target.value)} placeholder="Scan / enter barcode" /></div>
          <div className="space-y-2"><Label htmlFor="product-category">Category</Label><Select value={category} onValueChange={setCategory}><SelectTrigger id="product-category" aria-label="Product category"><SelectValue /></SelectTrigger><SelectContent>{categories.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent></Select></div>
          <div className="space-y-2"><Label htmlFor="product-unit">Unit</Label><Select value={unit} disabled={costLocked} onValueChange={(value) => setUnit(value as Product["unit"])}><SelectTrigger id="product-unit" aria-label="Product unit"><SelectValue /></SelectTrigger><SelectContent>{["pcs", "kg", "g", "litres", "boxes", "cartons", "dozens", "metres"].map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent></Select></div>
          <div className="space-y-2"><Label htmlFor="product-cost">{costLocked ? "Average unit cost" : "Opening unit cost"}</Label><Input id="product-cost" type="number" min="0" step="0.0001" value={cost} disabled={costLocked} onChange={(event) => setCost(event.target.value)} />{costLocked && <p className="text-xs leading-5 text-muted-foreground">Updated automatically using weighted-average cost when purchases are received.</p>}</div>
          <div className="space-y-2"><Label htmlFor="product-price">Selling price (per {unit})</Label><Input id="product-price" type="number" min="0" step="0.0001" value={price} onChange={(event) => setPrice(event.target.value)} /></div>
          <div className="space-y-2"><Label htmlFor="product-quantity">{costLocked ? "Stock on hand" : "Opening/current stock"}</Label><Input id="product-quantity" type="number" min="0" step={isFractionalUnit(unit) ? 0.001 : 1} value={qty} disabled={costLocked} onChange={(event) => setQty(event.target.value)} />{costLocked && <p className="text-xs leading-5 text-muted-foreground">Use Stock Movements to receive, dispatch or adjust inventory with an audit reason.</p>}</div>
          <div className="space-y-2"><Label htmlFor="product-reorder">Reorder level</Label><Input id="product-reorder" type="number" min="0" step={isFractionalUnit(unit) ? 0.001 : 1} value={reorder} onChange={(event) => setReorder(event.target.value)} /></div>
        </div>
        <DialogFooter><Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancel</Button><Button type="button" onClick={save} disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Add product"}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
