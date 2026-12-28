import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDailyBusinessTrendCore,
  buildProductProfitabilityCore,
  calculateRecordedTaxSummaryCore,
  comparePeriodValueCore,
  getComparableMonthRanges,
  isInLocalDateRange,
  summarizeExpensesByCategoryCore,
} from "../src/lib/business-analytics.mjs";
import {
  buildCsv,
  buildExcelXmlWorkbook,
  buildPrintableReportHtml,
  buildXlsxWorkbook,
} from "../src/lib/report-export.mjs";

 test("month-to-date comparison uses the same elapsed calendar day and caps short previous months", () => {
  const ranges = getComparableMonthRanges(new Date(2026, 2, 31, 16, 30));
  assert.deepEqual(ranges.current, { from: "2026-03-01", to: "2026-03-31" });
  assert.deepEqual(ranges.previous, { from: "2026-02-01", to: "2026-02-28" });
});

test("local date ranges include the complete final calendar day", () => {
  const finalLocalDay = new Date(2026, 11, 10, 23, 59, 59, 999).toISOString();
  const nextDay = new Date(2026, 11, 11, 0, 0, 0, 0).toISOString();
  assert.equal(isInLocalDateRange(finalLocalDay, "2026-12-01", "2026-12-10"), true);
  assert.equal(isInLocalDateRange(nextDay, "2026-12-01", "2026-12-10"), false);
  assert.equal(isInLocalDateRange("not-a-date", "2026-12-01", "2026-12-10"), false);
});

test("recorded tax summary nets sales and purchase return tax", () => {
  const result = calculateRecordedTaxSummaryCore({
    sales: [
      { id: "s1", tax: 160, createdAt: "2026-12-02T10:00:00Z" },
      { id: "s2", tax: 80, createdAt: "2026-11-30T10:00:00Z" },
    ],
    purchases: [{ id: "p1", tax: 90, createdAt: "2026-12-03T10:00:00Z" }],
    salesReturns: [{ id: "sr1", returnTaxAmount: 40, createdAt: "2026-12-04T10:00:00Z" }],
    purchaseReturns: [{ id: "pr1", returnTaxAmount: 10, createdAt: "2026-12-05T10:00:00Z" }],
    from: "2026-12-01",
    to: "2026-12-31",
  });
  assert.equal(result.outputTax, 160);
  assert.equal(result.outputTaxReversed, 40);
  assert.equal(result.netOutputTax, 120);
  assert.equal(result.inputTax, 90);
  assert.equal(result.inputTaxReversed, 10);
  assert.equal(result.netInputTax, 80);
  assert.equal(result.netTaxPosition, 40);
  assert.equal(result.salesCount, 1);
  assert.equal(result.purchaseCount, 1);
});

test("expense category summary excludes voided and invalid expense rows", () => {
  const rows = summarizeExpensesByCategoryCore([
    { amount: 120, category: "Transport", date: "2026-12-02" },
    { amount: 80, category: "Transport", date: "2026-12-03" },
    { amount: 50, category: "Utilities", date: "2026-12-04", voided: true },
    { amount: "bad", category: "Other", date: "2026-12-04" },
  ], "2026-12-01", "2026-12-31");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].category, "Transport");
  assert.equal(rows[0].amount, 200);
  assert.equal(rows[0].count, 2);
  assert.equal(rows[0].sharePercent, 100);
});

test("period comparison handles zero baselines without Infinity", () => {
  assert.equal(comparePeriodValueCore(150, 0).percentChange, null);
  assert.equal(comparePeriodValueCore(150, 0).isNew, true);
  assert.equal(comparePeriodValueCore(150, 100).percentChange, 50);
  assert.equal(comparePeriodValueCore(50, 100).direction, "down");
});

test("daily business trend includes returns and excludes voided expenses", () => {
  const rows = buildDailyBusinessTrendCore({
    now: new Date(2026, 11, 2, 18),
    days: 2,
    products: [{ id: "prod-1", costPrice: 30 }],
    sales: [{ id: "s1", createdAt: new Date(2026, 11, 2, 10).toISOString(), total: 200, tax: 0, items: [{ productId: "prod-1", quantity: 2, unitCost: 30 }] }],
    salesReturns: [{ id: "sr1", createdAt: new Date(2026, 11, 2, 11).toISOString(), returnNetAmount: 40, costOfGoodsReturned: 15 }],
    expenses: [
      { id: "e1", date: "2026-12-02", amount: 25 },
      { id: "e2", date: "2026-12-02", amount: 100, voided: true },
    ],
  });
  const today = rows.at(-1);
  assert.equal(rows.length, 2);
  assert.equal(today.netSales, 160);
  assert.equal(today.cogs, 45);
  assert.equal(today.grossProfit, 115);
  assert.equal(today.expenses, 25);
  assert.equal(today.operatingProfit, 90);
});

test("CSV export quotes cells and neutralizes formula-like text", () => {
  const csv = buildCsv(["Name", "Amount", "Note"], [["=HYPERLINK(\"x\")", -25, "hello, world"]]);
  assert.match(csv, /'=HYPERLINK/);
  assert.match(csv, /-25/);
  assert.match(csv, /"hello, world"/);
});

test("Excel workbook export escapes XML and creates distinct safe worksheet names", () => {
  const xml = buildExcelXmlWorkbook([
    { name: "Sales/2026", columns: ["Name", "Amount"], rows: [["A&B <Shop>", 120.5]] },
    { name: "Sales:2026", columns: ["Name"], rows: [["Second"]] },
  ], "finAI & Report");
  assert.match(xml, /finAI &amp; Report/);
  assert.match(xml, /A&amp;B &lt;Shop&gt;/);
  assert.match(xml, /ss:Name="Sales 2026"/);
  assert.match(xml, /ss:Name="Sales 2026 2"/);
  assert.match(xml, /ss:Type="Number">120\.5/);
});

test("printable report HTML escapes user-controlled content", () => {
  const html = buildPrintableReportHtml("Report <One>", "Range & currency", [
    { name: "Customers", columns: ["Name"], rows: [["<script>alert(1)</script>"]] },
  ]);
  assert.match(html, /Report &lt;One&gt;/);
  assert.match(html, /Range &amp; currency/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
});


test("XLSX export is a valid ZIP-based workbook with multiple worksheets", () => {
  const workbook = buildXlsxWorkbook([
    { name: "Summary", columns: ["Metric", "Value"], rows: [["Net sales", 125.5]] },
    { name: "Transactions", columns: ["Reference"], rows: [["INV-001"]] },
  ], "Sample report");
  assert.ok(workbook instanceof Uint8Array);
  assert.equal(workbook[0], 0x50);
  assert.equal(workbook[1], 0x4b);
  const archiveText = new TextDecoder().decode(workbook);
  assert.match(archiveText, /xl\/workbook\.xml/);
  assert.match(archiveText, /xl\/worksheets\/sheet2\.xml/);
  assert.match(archiveText, /INV-001/);
});


test("product profitability allocates invoice discounts proportionally before calculating margin", () => {
  const rows = buildProductProfitabilityCore({
    products: [
      { id: "a", name: "Product A", costPrice: 20 },
      { id: "b", name: "Product B", costPrice: 30 },
    ],
    sales: [{
      id: "s1", discount: 30, items: [
        { productId: "a", productName: "Product A", quantity: 2, unitPrice: 50, total: 100, unitCost: 20 },
        { productId: "b", productName: "Product B", quantity: 2, unitPrice: 50, total: 100, unitCost: 30 },
      ],
    }],
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(byId.get("a").revenue, 85);
  assert.equal(byId.get("a").cogs, 40);
  assert.equal(byId.get("a").profit, 45);
  assert.equal(byId.get("b").revenue, 85);
  assert.equal(byId.get("b").profit, 25);
});

test("product profitability applies partial returns against original discounted invoice-line value", () => {
  const sale = {
    id: "s1", discount: 30, items: [
      { productId: "a", productName: "Product A", quantity: 2, unitPrice: 50, total: 100, unitCost: 20 },
      { productId: "b", productName: "Product B", quantity: 2, unitPrice: 50, total: 100, unitCost: 30 },
    ],
  };
  const rows = buildProductProfitabilityCore({
    sales: [sale], allSales: [sale],
    products: [{ id: "a", name: "Product A" }, { id: "b", name: "Product B" }],
    salesReturns: [{
      id: "r1", saleId: "s1", createdAt: "2026-12-20T10:00:00Z", returnNetAmount: 42.5,
      items: [{ productId: "a", productName: "Product A", quantity: 1, total: 50, unitCost: 20 }],
    }],
  });
  const productA = rows.find((row) => row.id === "a");
  assert.equal(productA.sold, 1);
  assert.equal(productA.revenue, 42.5);
  assert.equal(productA.cogs, 20);
  assert.equal(productA.profit, 22.5);
});

test("returns in the selected period can be attributed to invoices from earlier periods", () => {
  const historicSale = {
    id: "old-sale", discount: 20, items: [
      { productId: "a", productName: "Product A", quantity: 2, unitPrice: 50, total: 100, unitCost: 20 },
    ],
  };
  const rows = buildProductProfitabilityCore({
    sales: [], allSales: [historicSale], products: [{ id: "a", name: "Product A" }],
    salesReturns: [{
      id: "r1", saleId: "old-sale", createdAt: "2026-12-20T10:00:00Z", returnNetAmount: 40,
      items: [{ productId: "a", productName: "Product A", quantity: 1, total: 50, unitCost: 20 }],
    }],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sold, -1);
  assert.equal(rows[0].revenue, -40);
  assert.equal(rows[0].cogs, -20);
  assert.equal(rows[0].profit, -20);
});


test("product returns preserve cumulative discount rounding across reporting periods", () => {
  const sale = {
    id: "old-sale", discount: 0, items: [
      { productId: "a", productName: "Product A", quantity: 3, unitPrice: 33.3333, total: 100, unitCost: 20 },
    ],
  };
  const priorReturn = {
    id: "old-return", saleId: "old-sale", createdAt: "2026-11-15T10:00:00Z",
    items: [{ productId: "a", productName: "Product A", quantity: 1, total: 33.33, unitCost: 20 }],
  };
  const currentReturn = {
    id: "current-return", saleId: "old-sale", createdAt: "2026-12-15T10:00:00Z", returnNetAmount: 33.34,
    items: [{ productId: "a", productName: "Product A", quantity: 1, total: 33.33, unitCost: 20 }],
  };
  const rows = buildProductProfitabilityCore({
    sales: [], allSales: [sale], salesReturns: [currentReturn], allSalesReturns: [priorReturn, currentReturn],
    products: [{ id: "a", name: "Product A" }],
  });
  assert.equal(rows[0].revenue, -33.34);
  assert.equal(rows[0].sold, -1);
});


import { getPaginationWindow, paginateItems } from "../src/lib/list-pagination.mjs";

test("pagination clamps out-of-range page numbers after filtering", () => {
  const result = getPaginationWindow(21, 9, 10);
  assert.equal(result.page, 3);
  assert.equal(result.pageCount, 3);
  assert.equal(result.startIndex, 20);
  assert.equal(result.endIndex, 21);
});

test("pagination safely handles empty collections and invalid page sizes", () => {
  const result = getPaginationWindow(0, -4, 7);
  assert.equal(result.page, 1);
  assert.equal(result.pageSize, 10);
  assert.equal(result.pageCount, 1);
  assert.equal(result.startIndex, 0);
  assert.equal(result.endIndex, 0);
});

test("page slicing returns only the requested records without mutating source data", () => {
  const source = Array.from({ length: 25 }, (_, index) => index + 1);
  const page = paginateItems(source, 2, 10);
  assert.deepEqual(page.items, Array.from({ length: 10 }, (_, index) => index + 11));
  assert.equal(source.length, 25);
  assert.equal(page.totalItems, 25);
});

test("pagination clamps a page to the final available page", () => {
  const result = getPaginationWindow(12, 999, 25);
  assert.equal(result.page, 1);
  assert.equal(result.pageCount, 1);
});
