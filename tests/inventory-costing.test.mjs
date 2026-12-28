import test from "node:test";
import assert from "node:assert/strict";
import {
  allocatePurchaseDiscount,
  calculateWeightedAverageCost,
  isFractionalUnit,
  roundQuantity,
  validateUnitQuantity,
} from "../src/lib/inventory-costing.mjs";
import { calculateStockDelta } from "../src/lib/financial-integrity.mjs";

test("fractional stock units are limited to weight, volume and length units", () => {
  for (const unit of ["kg", "g", "litres", "metres"]) assert.equal(isFractionalUnit(unit), true);
  for (const unit of ["pcs", "boxes", "cartons", "dozens"]) assert.equal(isFractionalUnit(unit), false);
  assert.equal(validateUnitQuantity(1.275, "kg"), 1.275);
  assert.equal(validateUnitQuantity(2, "pcs"), 2);
  assert.throws(() => validateUnitQuantity(1.25, "pcs"), /whole number/);
  assert.throws(() => validateUnitQuantity(0, "kg"), /Quantity/);
  assert.equal(validateUnitQuantity(0, "kg", "Opening stock", true), 0);
});

test("stock quantities retain three decimal places without money rounding", () => {
  assert.equal(roundQuantity(0.125), 0.125);
  assert.equal(roundQuantity(1.2346), 1.235);
  assert.throws(() => roundQuantity(0.0001), /at least 0.001/);
});

test("manual adjustment direction is explicit and stock in/out signs stay consistent", () => {
  assert.equal(calculateStockDelta("adjustment", 2.5, "increase"), 2.5);
  assert.equal(calculateStockDelta("adjustment", 2.5, "decrease"), -2.5);
  assert.equal(calculateStockDelta("stock-in", 2.5), 2.5);
  assert.equal(calculateStockDelta("stock-out", 1), -1);
  assert.throws(() => calculateStockDelta("adjustment", 1, "sideways"), /direction/);
});

test("purchase invoice discount is allocated proportionally to line costs", () => {
  const allocations = allocatePurchaseDiscount([
    { quantity: 2, total: 200 },
    { quantity: 1, total: 100 },
  ], 15);
  assert.deepEqual(allocations.map((item) => item.discountAllocated), [10, 5]);
  assert.deepEqual(allocations.map((item) => item.effectiveUnitCost), [95, 95]);
});

test("purchase discount allocation preserves product and price fields for transaction records", () => {
  const lines = [
    { productId: "product-1", productName: "Rice", quantity: 2.5, unitCost: 12.3456, total: 30.86 },
  ];
  const [allocated] = allocatePurchaseDiscount(lines, 0.86);
  assert.equal(allocated.productId, "product-1");
  assert.equal(allocated.productName, "Rice");
  assert.equal(allocated.quantity, 2.5);
  assert.equal(allocated.unitCost, 12.3456);
  assert.equal(allocated.total, 30.86);
  assert.equal(allocated.discountAllocated, 0.86);
  assert.equal(allocated.effectiveUnitCost, 12);
});

test("purchase discount allocation preserves the full discount despite cent rounding", () => {
  const allocations = allocatePurchaseDiscount([
    { quantity: 3, total: 10 },
    { quantity: 7, total: 23 },
    { quantity: 1, total: 7 },
  ], 1.01);
  assert.equal(Number(allocations.reduce((sum, item) => sum + item.discountAllocated, 0).toFixed(2)), 1.01);
  assert.ok(allocations.every((item) => item.effectiveUnitCost >= 0));
});

test("weighted average cost combines existing stock value and discounted receipt value", () => {
  assert.equal(calculateWeightedAverageCost({
    currentQuantity: 10,
    currentUnitCost: 80,
    receivedQuantity: 5,
    receivedUnitCost: 100,
  }), 86.6667);
});

test("first receipt establishes the moving average cost", () => {
  assert.equal(calculateWeightedAverageCost({
    currentQuantity: 0,
    currentUnitCost: 0,
    receivedQuantity: 2.5,
    receivedUnitCost: 12.3456,
  }), 12.3456);
});
