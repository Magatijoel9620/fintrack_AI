"use client";

import { useDeferredValue, useMemo, useRef, useState } from "react";
import { useInventory } from "@/context/inventory-context";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { DataListPagination, DataListToolbar } from "@/components/inventory/data-list-controls";
import { usePaginatedList } from "@/hooks/use-paginated-list";
import { isFractionalUnit } from "@/lib/inventory-costing.mjs";

export default function StockView() {
  const { products, movements, adjustStock } = useInventory();
  const { toast } = useToast();
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [type, setType] = useState<"stock-in" | "stock-out" | "adjustment" | "damage">("stock-in");
  const [adjustmentDirection, setAdjustmentDirection] = useState<"increase" | "decrease">("increase");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [movementQuery, setMovementQuery] = useState("");
  const [movementType, setMovementType] = useState("all");
  const deferredMovementQuery = useDeferredValue(movementQuery);
  const movementRequest = useRef<{ fingerprint: string; id: string } | null>(null);

  const selectedProduct = useMemo(
    () => products.find((product) => product.id === productId),
    [products, productId],
  );
  const fractional = selectedProduct ? isFractionalUnit(selectedProduct.unit) : false;
  const step = fractional ? "0.001" : "1";
  const filteredMovements = useMemo(() => {
    const needle = deferredMovementQuery.trim().toLocaleLowerCase();
    return movements
      .filter((movement) => {
        const searchable = `${movement.productName} ${movement.reference ?? ""} ${movement.note ?? ""} ${movement.type}`.toLocaleLowerCase();
        return (!needle || searchable.includes(needle)) && (movementType === "all" || movement.type === movementType);
      })
      .sort((first, second) => new Date(second.createdAt).getTime() - new Date(first.createdAt).getTime());
  }, [movements, deferredMovementQuery, movementType]);
  const movementPagination = usePaginatedList(filteredMovements, 10);

  const submit = async () => {
    if (!selectedProduct) {
      toast({ variant: "destructive", title: "Select a product", description: "Choose the item whose stock you want to update." });
      return;
    }
    const parsedQuantity = Number(quantity);
    if (!Number.isFinite(parsedQuantity) || parsedQuantity <= 0) {
      toast({ variant: "destructive", title: "Enter a valid quantity", description: "Quantity must be greater than zero." });
      return;
    }
    if (!fractional && !Number.isInteger(parsedQuantity)) {
      toast({ variant: "destructive", title: "Whole quantity required", description: `${selectedProduct.unit} must be entered in whole units.` });
      return;
    }
    if ((type === "adjustment" || type === "damage") && !note.trim()) {
      toast({ variant: "destructive", title: "Reason required", description: "Add a note explaining this adjustment or damaged stock." });
      return;
    }

    const movementPayload = { productId, quantity: parsedQuantity, type, note: note.trim(), direction: adjustmentDirection };
    const fingerprint = JSON.stringify(movementPayload);
    if (!movementRequest.current || movementRequest.current.fingerprint !== fingerprint) {
      movementRequest.current = { fingerprint, id: `mov-${crypto.randomUUID().replaceAll("-", "")}` };
    }
    setSaving(true);
    try {
      await adjustStock(productId, parsedQuantity, type, note.trim() || undefined, undefined, adjustmentDirection, movementRequest.current.id);
      movementRequest.current = null;
      setQuantity("1");
      setNote("");
    } catch (error) {
      toast({
        variant: "destructive",
        title: "Stock update failed",
        description: error instanceof Error ? error.message : "Please retry.",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(300px,360px)_1fr]">
      <Card className="h-fit">
        <CardHeader>
          <CardTitle>Stock movement</CardTitle>
          <CardDescription>Record a receipt, dispatch, count correction or damaged stock.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="stock-product">Product</Label>
            <Select value={productId} onValueChange={setProductId}>
              <SelectTrigger id="stock-product" aria-label="Select product for stock movement"><SelectValue placeholder="Select product" /></SelectTrigger>
              <SelectContent>
                {products.filter((product) => product.isActive).map((product) => (
                  <SelectItem key={product.id} value={product.id}>
                    {product.name} ({product.quantity} {product.unit})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="stock-movement-type">Movement</Label>
            <Select value={type} onValueChange={(value) => setType(value as typeof type)}>
              <SelectTrigger id="stock-movement-type" aria-label="Stock movement type"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="stock-in">Stock In</SelectItem>
                <SelectItem value="stock-out">Stock Out</SelectItem>
                <SelectItem value="adjustment">Stock count adjustment</SelectItem>
                <SelectItem value="damage">Damaged / written off</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {type === "adjustment" && (
            <div className="space-y-2">
              <Label htmlFor="stock-adjustment-direction">Adjustment direction</Label>
              <Select value={adjustmentDirection} onValueChange={(value) => setAdjustmentDirection(value as typeof adjustmentDirection)}>
                <SelectTrigger id="stock-adjustment-direction" aria-label="Adjustment direction"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="increase">Increase stock (physical count is higher)</SelectItem>
                  <SelectItem value="decrease">Decrease stock (physical count is lower)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}

          <div className="space-y-2">
            <Label htmlFor="stock-quantity">Quantity {selectedProduct ? `(${selectedProduct.unit})` : ""}</Label>
            <Input
              id="stock-quantity"
              aria-label="Stock movement quantity"
              type="number"
              min={fractional ? "0.001" : "1"}
              step={step}
              inputMode={fractional ? "decimal" : "numeric"}
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
            />
            {selectedProduct && <p className="text-xs text-muted-foreground">Current balance: {selectedProduct.quantity} {selectedProduct.unit}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="stock-movement-note">{type === "adjustment" || type === "damage" ? "Reason (required)" : "Note / reference"}</Label>
            <Input id="stock-movement-note" aria-label="Stock movement reason or reference" value={note} onChange={(event) => setNote(event.target.value)} placeholder="e.g. Physical stock count, expiry, breakage" />
          </div>

          <Button className="w-full" onClick={submit} disabled={saving || !productId}>
            {saving ? "Recording…" : "Record movement"}
          </Button>
        </CardContent>
      </Card>

      <Card className="min-w-0 rounded-2xl">
        <CardHeader>
          <CardTitle>Movement history</CardTitle>
          <CardDescription>Each stock change is recorded with its before-and-after balance.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <DataListToolbar value={movementQuery} onChange={(value) => { setMovementQuery(value); movementPagination.resetPage(); }} placeholder="Search product, movement, reference or reason…" resultCount={filteredMovements.length} resultLabel="movements"
            filters={<Select value={movementType} onValueChange={(value) => { setMovementType(value); movementPagination.resetPage(); }}><SelectTrigger className="h-11 w-full sm:w-48" aria-label="Filter stock movements by type"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All movement types</SelectItem><SelectItem value="stock-in">Stock in</SelectItem><SelectItem value="stock-out">Stock out</SelectItem><SelectItem value="purchase">Purchases</SelectItem><SelectItem value="sale">Sales</SelectItem><SelectItem value="adjustment">Adjustments</SelectItem><SelectItem value="damage">Damage</SelectItem><SelectItem value="return">Returns</SelectItem></SelectContent></Select>} />
          <div className="hidden overflow-x-auto rounded-xl border md:block">
            <Table>
              <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Product</TableHead><TableHead>Type</TableHead><TableHead className="text-right">Change</TableHead><TableHead className="text-right">Balance after</TableHead><TableHead>Reason / reference</TableHead></TableRow></TableHeader>
              <TableBody>
                {movementPagination.pageItems.map((movement) => <TableRow key={movement.id} className="h-14">
                  <TableCell className="whitespace-nowrap text-sm">{new Date(movement.createdAt).toLocaleString()}</TableCell>
                  <TableCell className="font-semibold">{movement.productName}</TableCell>
                  <TableCell className="capitalize">{movement.type.replaceAll("-", " ")}</TableCell>
                  <TableCell className={`text-right font-medium tabular-nums ${movement.quantity > 0 ? "text-emerald-600" : "text-destructive"}`}>{movement.quantity > 0 ? "+" : ""}{movement.quantity}</TableCell>
                  <TableCell className="text-right tabular-nums">{movement.newQuantity ?? "—"}</TableCell>
                  <TableCell className="max-w-56 truncate">{movement.reference || movement.note || "—"}</TableCell>
                </TableRow>)}
                {!movementPagination.pageItems.length && <TableRow><TableCell colSpan={6} className="h-24 text-center text-muted-foreground">{movements.length ? "No stock movements match these filters." : "Stock movements will appear here as you work."}</TableCell></TableRow>}
              </TableBody>
            </Table>
          </div>
          <div className="grid gap-3 md:hidden">
            {movementPagination.pageItems.map((movement) => <article key={movement.id} className="rounded-xl border p-4">
              <div className="flex items-start justify-between gap-3"><div className="min-w-0"><h3 className="break-words font-semibold">{movement.productName}</h3><p className="mt-1 text-xs text-muted-foreground">{new Date(movement.createdAt).toLocaleString()}</p></div><Badge variant="outline" className="shrink-0 capitalize">{movement.type.replaceAll("-", " ")}</Badge></div>
              <div className="mt-3 grid grid-cols-2 gap-3"><div><p className="text-sm text-muted-foreground">Change</p><p className={`font-semibold tabular-nums ${movement.quantity > 0 ? "text-emerald-600" : "text-destructive"}`}>{movement.quantity > 0 ? "+" : ""}{movement.quantity}</p></div><div><p className="text-sm text-muted-foreground">Balance after</p><p className="font-semibold tabular-nums">{movement.newQuantity ?? "—"}</p></div></div>
              <p className="mt-2 break-words text-sm text-muted-foreground">{movement.reference || movement.note || "No reason / reference"}</p>
            </article>)}
            {!movementPagination.pageItems.length && <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">{movements.length ? "No stock movements match these filters." : "Stock movements will appear here as you work."}</p>}
          </div>
          <DataListPagination {...movementPagination} onPageChange={movementPagination.setPage} onPageSizeChange={movementPagination.setPageSize} label="movements" />
        </CardContent>
      </Card>
    </div>
  );
}
