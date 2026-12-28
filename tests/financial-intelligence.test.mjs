import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateUnusualExpenses,
  evaluateCashflowWarning,
  evaluateGrossMarginTrend,
} from '../functions/src/financial-intelligence-core.js';

const NOW = Date.parse('2026-12-28T08:00:00+03:00');
const day = (offset) => new Date(NOW + offset * 86400000).toISOString();

test('unusual expense detection requires comparable same-category history', () => {
  const history = [100, 110, 95, 105, 120].map((amount, index) => ({ id: `h${index}`, category: 'Transport', amount, date: day(-20 + index) }));
  const result = evaluateUnusualExpenses([...history, { id: 'new', category: 'Transport', amount: 350, date: day(-1) }], NOW);
  assert.equal(result.length, 1);
  assert.equal(result[0].expenseId, 'new');
  assert.equal(result[0].baselineMedian, 105);
  assert.equal(result[0].sampleSize, 5);
});

test('unusual expense detection ignores voided, old and insufficient-history expenses', () => {
  const rows = [
    { id: 'a', category: 'Fuel', amount: 50, date: day(-2), voided: true },
    { id: 'b', category: 'One-off', amount: 900, date: day(-1) },
    { id: 'c', category: 'Old', amount: 1000, date: day(-150) },
  ];
  assert.deepEqual(evaluateUnusualExpenses(rows, NOW), []);
});

test('cashflow warning estimates runway only from active accounts in the workspace currency', () => {
  const accounts = [
    { id: 'cash', type: 'cash', currency: 'KES', currentBalance: 7000, isActive: true },
    { id: 'bank', type: 'bank', currency: 'KES', currentBalance: 3000, isActive: true },
    { id: 'usd', type: 'bank', currency: 'USD', currentBalance: 900000, isActive: true },
    { id: 'closed', type: 'cash', currency: 'KES', currentBalance: 50000, isActive: false },
  ];
  const entries = [{ accountId: 'cash', signedAmount: -30000, effectiveAt: day(-2) }];
  const result = evaluateCashflowWarning(accounts, entries, NOW, { currency: 'KES' });
  assert.equal(result.liquidity, 10000);
  assert.equal(result.dailyNetBurn, 1000);
  assert.equal(result.runwayDays, 10);
  assert.equal(result.severity, 'warning');
});

test('cashflow warning marks negative available liquidity as critical', () => {
  const result = evaluateCashflowWarning([{ id: 'cash', type: 'cash', currency: 'KES', currentBalance: -100, isActive: true }], [], NOW, { currency: 'KES' });
  assert.equal(result.severity, 'critical');
  assert.equal(result.negativeBalance, true);
});

test('cashflow warning stays silent without negative balance or observed net burn', () => {
  const result = evaluateCashflowWarning([{ id: 'cash', type: 'cash', currency: 'KES', currentBalance: 5000, isActive: true }], [], NOW, { currency: 'KES' });
  assert.equal(result, null);
});

test('gross margin trend detects a material decline using saved item cost snapshots and returns', () => {
  const sales = [
    { id: 'previous', total: 1000, tax: 0, createdAt: day(-40), items: [{ quantity: 10, unitCost: 50 }] },
    { id: 'current', total: 1000, tax: 0, createdAt: day(-2), items: [{ quantity: 10, unitCost: 75 }] },
    { id: 'reversed', total: 9000, tax: 0, createdAt: day(-1), reversedAt: day(-1), items: [{ quantity: 10, unitCost: 1 }] },
  ];
  const returns = [{ id: 'return', returnNetAmount: 100, costOfGoodsReturned: 75, createdAt: day(-1) }];
  const result = evaluateGrossMarginTrend(sales, returns, NOW);
  assert.ok(result);
  assert.ok(result.changePoints < -5);
  assert.equal(result.currentRevenue, 900);
  assert.equal(result.currentGrossProfit, 225);
});

test('gross margin trend does not create a claim without two comparable periods', () => {
  const result = evaluateGrossMarginTrend([{ id: 'only', total: 500, tax: 0, createdAt: day(-1), items: [{ quantity: 1, unitCost: 100 }] }], [], NOW);
  assert.equal(result, null);
});
