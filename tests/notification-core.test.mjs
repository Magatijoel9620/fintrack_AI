import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateInvoiceBalancesForAlerts,
  shouldNotifyForAlertState,
  invoiceDueTimestamp,
  evaluateBudgetThresholds,
  evaluateSubscriptionExpiry,
  compareSalesPeriods,
} from '../functions/src/notification-core.js';

const NOW = new Date('2026-12-28T08:00:00+03:00').getTime();

test('customer overdue balances replay upfront, explicit and legacy FIFO payments plus credit notes', () => {
  const invoices = [
    { id: 's1', customerId: 'c1', invoiceNumber: 'INV-1', total: 1000, amountPaid: 100, createdAt: '2026-11-01T09:00:00.000Z' },
    { id: 's2', customerId: 'c1', invoiceNumber: 'INV-2', total: 800, amountPaid: 0, createdAt: '2026-11-05T09:00:00.000Z' },
    { id: 's3', customerId: 'c2', invoiceNumber: 'INV-3', total: 200, amountPaid: 0, createdAt: '2026-11-01T09:00:00.000Z' },
  ];
  const payments = [
    { id: 'p1', partyType: 'customer', partyId: 'c1', amount: 400, createdAt: '2026-11-10T09:00:00.000Z', allocations: [{ invoiceId: 's2', amount: 200 }] },
  ];
  const credits = [{ id: 'cn1', partyType: 'customer', partyId: 'c1', invoiceId: 's1', amount: 50, createdAt: '2026-11-12T09:00:00.000Z' }];
  const rows = calculateInvoiceBalancesForAlerts(invoices, payments, 'customer', credits, NOW);
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.invoiceId, row.balance])), { s1: 650, s2: 600, s3: 200 });
});

test('invoice due timestamp honours explicit dates and uses configured age fallback', () => {
  assert.equal(invoiceDueTimestamp({ dueDate: '2026-12-01' }), new Date('2026-12-01T23:59:59.999+03:00').getTime());
  assert.equal(invoiceDueTimestamp({ createdAt: '2026-12-01T10:00:00.000Z' }, 14), Date.parse('2026-12-15T10:00:00.000Z'));
});

test('budget thresholds ignore voided and invalid expense rows and use Nairobi month', () => {
  const rows = evaluateBudgetThresholds([
    { amount: 800, date: '2026-12-01', voided: false },
    { amount: 300, date: '2026-12-03', voided: true },
    { amount: 100, date: '2026-11-30', voided: false },
  ], 1000, NOW);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].threshold, 80);
  assert.equal(rows[0].usage, 800);
  assert.equal(rows[0].month, '2026-12');
});

test('budget emits both threshold crossings after 100 percent', () => {
  const rows = evaluateBudgetThresholds([{ amount: 1250, date: '2026-12-12' }], 1000, NOW);
  assert.deepEqual(rows.map((row) => row.threshold), [80, 100]);
});

test('subscription expiry provides 7, 3 and 1 day warning windows and expired status', () => {
  const end = NOW + 2 * 24 * 60 * 60 * 1000;
  const warnings = evaluateSubscriptionExpiry({ status: 'trialing', trialEndsAt: new Date(end) }, NOW);
  assert.deepEqual(warnings.map((item) => item.threshold), [3]);
  assert.equal(evaluateSubscriptionExpiry({ status: 'trialing', trialEndsAt: new Date(NOW + 7 * 86400000) }, NOW)[0].threshold, 7);
  assert.equal(evaluateSubscriptionExpiry({ status: 'trialing', trialEndsAt: new Date(NOW + 86400000) }, NOW)[0].threshold, 1);
  assert.equal(evaluateSubscriptionExpiry({ status: 'past_due', currentPeriodEnd: new Date(NOW + 20 * 86400000) }, NOW)[0].kind, 'status');
  const expired = evaluateSubscriptionExpiry({ status: 'active', currentPeriodEnd: new Date(NOW - 1000) }, NOW);
  assert.equal(expired[0].kind, 'expired');
});

test('sales trend compares net sales after returns and ignores reversed sales', () => {
  const sales = [
    { id: 's-current', total: 700, tax: 0, createdAt: new Date(NOW - 1000).toISOString() },
    { id: 's-old', total: 1000, tax: 0, createdAt: new Date(NOW - 8 * 86400000).toISOString() },
    { id: 's-reversed', total: 900, tax: 0, createdAt: new Date(NOW - 500).toISOString(), reversedAt: 'now' },
  ];
  const returns = [{ id: 'r1', returnNetAmount: 100, createdAt: new Date(NOW - 500).toISOString() }];
  const result = compareSalesPeriods(sales, returns, NOW);
  assert.equal(result.current, 600);
  assert.equal(result.previous, 1000);
  assert.equal(result.direction, 'down');
  assert.equal(result.changePercent, -40);
});


test('settled invoices remain available so overdue alert state can be re-armed', () => {
  const rows = calculateInvoiceBalancesForAlerts([
    { id: 'paid', customerId: 'c1', total: 100, amountPaid: 100, createdAt: '2026-11-01T09:00:00.000Z' },
    { id: 'open', customerId: 'c1', total: 100, amountPaid: 0, createdAt: '2026-11-02T09:00:00.000Z' },
  ], [], 'customer', [], NOW, true);
  assert.equal(rows.find((row) => row.invoiceId === 'paid')?.balance, 0);
  assert.equal(rows.find((row) => row.invoiceId === 'open')?.balance, 100);
});

test('alert transitions suppress duplicates and re-arm resolved alerts', () => {
  assert.equal(shouldNotifyForAlertState({ active: true }, true), false);
  assert.equal(shouldNotifyForAlertState({ active: false }, true), true);
  assert.equal(shouldNotifyForAlertState({ active: true, lastTriggeredPeriod: '2026-12' }, true, '2026-12'), false);
  assert.equal(shouldNotifyForAlertState({ active: true, lastTriggeredPeriod: '2026-11' }, true, '2026-12'), true);
  assert.equal(shouldNotifyForAlertState({ active: true }, false), false);
});
