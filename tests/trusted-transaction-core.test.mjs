import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const integrity = require("../functions/src/financial-integrity.js");

test("trusted transaction totals preserve four-decimal unit prices", () => {
  const totals = integrity.calculateTotals({
    items: [{ productId: "flour", quantity: 1000, unitPrice: 0.005 }],
    priceField: "unitPrice",
    amountPaid: 5,
  });
  assert.equal(totals.items[0].unitPrice, 0.005);
  assert.equal(totals.subtotal, 5);
  assert.equal(totals.total, 5);
});

test("trusted transaction totals preserve sub-cent purchase unit costs", () => {
  const totals = integrity.calculateTotals({
    items: [{ productId: "oil", quantity: 200, unitCost: 0.0035 }],
    priceField: "unitCost",
    amountPaid: 0.7,
  });
  assert.equal(totals.items[0].unitCost, 0.0035);
  assert.equal(totals.subtotal, 0.7);
});

test("quantity precision is unit-aware", () => {
  assert.equal(integrity.validateUnitQuantity(1.234, "kg"), 1.234);
  assert.equal(integrity.validateUnitQuantity(3, "pcs"), 3);
  assert.throws(() => integrity.validateUnitQuantity(1.2345, "kg"), /three decimal places/);
  assert.throws(() => integrity.validateUnitQuantity(1.5, "pcs"), /whole number/);
});

test("weighted-average cost includes existing and received inventory", () => {
  assert.equal(integrity.calculateWeightedAverageCost({
    currentQuantity: 10,
    currentUnitCost: 40,
    receivedQuantity: 10,
    receivedUnitCost: 60,
  }), 50);
});

test("weighted-average cost uses receipt cost when opening inventory is zero", () => {
  assert.equal(integrity.calculateWeightedAverageCost({
    currentQuantity: 0,
    currentUnitCost: 0,
    receivedQuantity: 4,
    receivedUnitCost: 12.34567,
  }), 12.3457);
});

test("purchase discount allocation is proportional and sums exactly to invoice discount", () => {
  const allocated = integrity.allocatePurchaseDiscount([
    { productId: "a", quantity: 10, unitCost: 10, total: 100 },
    { productId: "b", quantity: 5, unitCost: 10, total: 50 },
  ], 15);
  assert.deepEqual(allocated.map((item) => item.discountAllocated), [10, 5]);
  assert.deepEqual(allocated.map((item) => item.effectiveUnitCost), [9, 9]);
  assert.equal(allocated.reduce((sum, item) => sum + item.discountAllocated, 0), 15);
});

test("purchase discount allocation uses cent precision without exceeding any line", () => {
  const allocated = integrity.allocatePurchaseDiscount([
    { productId: "small-a", quantity: 1, unitCost: 0.01, total: 0.01 },
    { productId: "large", quantity: 1, unitCost: 99, total: 99 },
    { productId: "small-b", quantity: 1, unitCost: 0.01, total: 0.01 },
  ], 50.01);
  const allocatedCents = allocated.map((item) => Math.round(item.discountAllocated * 100));
  assert.equal(allocatedCents.reduce((sum, value) => sum + value, 0), 5001);
  assert.ok(allocated.every((item) => item.discountAllocated >= 0 && item.discountAllocated <= item.total));
});

test("stock adjustment direction is explicit while damage remains negative", () => {
  assert.equal(integrity.calculateStockDelta("adjustment", 2, "increase"), 2);
  assert.equal(integrity.calculateStockDelta("adjustment", 2, "decrease"), -2);
  assert.equal(integrity.calculateStockDelta("damage", 2, "increase"), -2);
  assert.equal(integrity.calculateStockDelta("return", 2), 2);
});

test("trusted payment allocation applies a payment FIFO across oldest open invoices", () => {
  const allocations = integrity.allocatePaymentAcrossInvoices([
    { id: "invoice-old", customerId: "customer-1", invoiceNumber: "INV-OLD", total: 100, amountPaid: 20, createdAt: "2026-12-01T09:00:00.000Z" },
    { id: "invoice-new", customerId: "customer-1", invoiceNumber: "INV-NEW", total: 100, amountPaid: 0, createdAt: "2026-12-02T09:00:00.000Z" },
  ], [], "customer", "customer-1", 110);
  assert.deepEqual(allocations, [
    { invoiceId: "invoice-old", invoiceNumber: "INV-OLD", amount: 80 },
    { invoiceId: "invoice-new", invoiceNumber: "INV-NEW", amount: 30 },
  ]);
});

test("trusted payment allocation supports legacy unallocated payments", () => {
  const allocations = integrity.allocatePaymentAcrossInvoices([
    { id: "invoice-old", customerId: "customer-1", invoiceNumber: "INV-OLD", total: 100, amountPaid: 0, createdAt: "2026-12-01T09:00:00.000Z" },
    { id: "invoice-new", customerId: "customer-1", invoiceNumber: "INV-NEW", total: 100, amountPaid: 0, createdAt: "2026-12-02T09:00:00.000Z" },
  ], [
    { id: "legacy-payment", partyType: "customer", partyId: "customer-1", amount: 60, createdAt: "2026-12-03T09:00:00.000Z" },
  ], "customer", "customer-1", 50);
  assert.deepEqual(allocations, [{ invoiceId: "invoice-old", invoiceNumber: "INV-OLD", amount: 40 }, { invoiceId: "invoice-new", invoiceNumber: "INV-NEW", amount: 10 }]);
});

test("unit-price precision and computed monetary bounds remain enforced", () => {
  assert.equal(integrity.roundUnitPrice(0.0001), 0.0001);
  assert.equal(integrity.roundUnitCost(123.45678), 123.4568);
  assert.throws(() => integrity.roundMoney(1e15), /supported range/);
});


test("trusted payment allocation does not replay a legacy payment against a future invoice", () => {
  const allocations = integrity.allocatePaymentAcrossInvoices([
    { id: "future-invoice", customerId: "customer-1", invoiceNumber: "FUTURE-001", total: 100, amountPaid: 0, createdAt: "2026-12-05T10:00:00.000Z" },
  ], [
    { id: "early-payment", partyType: "customer", partyId: "customer-1", amount: 100, createdAt: "2026-12-04T10:00:00.000Z" },
  ], "customer", "customer-1", 25);
  assert.deepEqual(allocations, [{ invoiceId: "future-invoice", invoiceNumber: "FUTURE-001", amount: 25 }]);
});


test("trusted allocation replays saved invoice allocations before a subsequent payment", () => {
  const allocations = integrity.allocatePaymentAcrossInvoices([
    { id: "allocated-old", customerId: "customer-1", invoiceNumber: "ALLOC-OLD", total: 100, amountPaid: 0, createdAt: "2026-12-01T09:00:00.000Z" },
    { id: "allocated-new", customerId: "customer-1", invoiceNumber: "ALLOC-NEW", total: 100, amountPaid: 0, createdAt: "2026-12-02T09:00:00.000Z" },
  ], [{
    id: "explicit-payment",
    partyType: "customer",
    partyId: "customer-1",
    amount: 80,
    allocations: [{ invoiceId: "allocated-old", invoiceNumber: "ALLOC-OLD", amount: 80 }],
    createdAt: "2026-12-03T09:00:00.000Z",
  }], "customer", "customer-1", 40);
  assert.deepEqual(allocations, [
    { invoiceId: "allocated-old", invoiceNumber: "ALLOC-OLD", amount: 20 },
    { invoiceId: "allocated-new", invoiceNumber: "ALLOC-NEW", amount: 20 },
  ]);
});
