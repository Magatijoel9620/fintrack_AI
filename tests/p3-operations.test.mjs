import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateCashSession,
  calculateReturnAmount,
  calculateReturnBreakdown,
  calculateStatementReconciliation,
  splitReturnCredit,
  validateStatementMatch,
} from '../functions/src/operations-core.js';
import { estimateReturnAmount } from '../src/lib/return-value.mjs';

test('cash session reconciles opening float, inflows, outflows and variance', () => {
  const result = calculateCashSession({
    openingFloat: 1000,
    signedEntries: [{ signedAmount: 500 }, { signedAmount: -200 }, { signedAmount: 75 }],
    closingCounted: 1330,
  });
  assert.deepEqual(result, {
    openingFloat: 1000, cashIn: 575, cashOut: 200,
    expectedClosing: 1375, closingCounted: 1330, variance: -45,
  });
});

test('return value allocates invoice discount and tax proportionally', () => {
  const invoice = {
    discount: 10, tax: 9,
    items: [
      { productId: 'a', quantity: 2, unitPrice: 50, total: 100 },
      { productId: 'b', quantity: 1, unitPrice: 100, total: 100 },
    ],
  };
  const requested = [{ productId: 'a', quantity: 1 }];
  assert.equal(calculateReturnAmount(invoice, requested), 49.75);
  assert.equal(estimateReturnAmount(invoice, requested), 49.75);
});

test('return settlement splits paid refund and unpaid credit note safely', () => {
  assert.deepEqual(splitReturnCredit({
    returnAmount: 80, outstandingBalance: 30, refundablePaidBalance: 50, requestedRefundAmount: 50,
  }), { returnAmount: 80, refundAmount: 50, creditNoteAmount: 30 });
  assert.throws(() => splitReturnCredit({
    returnAmount: 80, outstandingBalance: 20, refundablePaidBalance: 50, requestedRefundAmount: 50,
  }), /credit note exceeds/i);
});

test('statement match rejects amount, direction, payment method and date mismatches', () => {
  const line = { status: 'unmatched', amount: 125, direction: 'out', postedAt: '2026-12-10T10:00:00.000Z', paymentMethod: 'mpesa' };
  const source = { amount: 125, direction: 'out', createdAt: '2026-12-11T10:00:00.000Z', paymentMethod: 'mpesa' };
  assert.equal(validateStatementMatch(line, source).matched, true);
  assert.throws(() => validateStatementMatch({ ...line, direction: 'in' }, source), /directions do not match/i);
  assert.throws(() => validateStatementMatch(line, { ...source, amount: 124 }), /amount does not match/i);
  assert.throws(() => validateStatementMatch(line, { ...source, paymentMethod: 'cash' }), /payment methods do not match/i);
  assert.throws(() => validateStatementMatch(line, { ...source, createdAt: '2026-12-25T10:00:00.000Z' }), /more than seven days/i);
});

test('client return estimate matches trusted return valuation for full and partial returns', () => {
  const invoice = {
    discount: 2.01, tax: 1.21,
    items: [
      { productId: 'x', quantity: 3, unitPrice: 10, total: 30 },
      { productId: 'y', quantity: 2, unitPrice: 5, total: 10 },
    ],
  };
  for (const requested of [
    [{ productId: 'x', quantity: 1 }],
    [{ productId: 'x', quantity: 3 }, { productId: 'y', quantity: 1 }],
    [{ productId: 'x', quantity: 3 }, { productId: 'y', quantity: 2 }],
  ]) {
    assert.equal(estimateReturnAmount(invoice, requested), calculateReturnAmount(invoice, requested));
  }
});

test('return breakdown preserves the invoice net, tax and gross value when every item is returned', () => {
  const invoice = {
    discount: 10, tax: 9,
    items: [
      { productId: 'a', quantity: 2, unitPrice: 50, total: 100 },
      { productId: 'b', quantity: 1, unitPrice: 100, total: 100 },
    ],
  };
  const result = calculateReturnBreakdown(invoice, [
    { productId: 'a', quantity: 2 },
    { productId: 'b', quantity: 1 },
  ]);
  assert.deepEqual(result, { netAmount: 190, taxAmount: 9, totalAmount: 199 });
});


test('partial returns allocate rounding cents cumulatively without gain or loss', () => {
  const invoice = { discount: 0.01, tax: 0, items: [{ productId: 'one', quantity: 3, unitPrice: 3.3367, total: 10.01 }] };
  const previous = [];
  const pieces = [];
  for (let index = 0; index < 3; index += 1) {
    const requested = [{ productId: 'one', quantity: 1 }];
    const trusted = calculateReturnBreakdown(invoice, requested, previous);
    const client = estimateReturnAmount(invoice, requested, previous);
    assert.equal(client, trusted.totalAmount);
    pieces.push(trusted.totalAmount);
    previous.push(...requested);
  }
  assert.equal(pieces.reduce((sum, value) => sum + value, 0), 10);
});


test('bank reconciliation compares statement close to effective-dated cashbook balance', () => {
  const result = calculateStatementReconciliation({
    statementClosingBalance: 1325,
    periodEnd: '2026-12-31T23:59:59.999Z',
    arithmeticVariance: 0,
    excludedLineCount: 0,
    unmatchedLineCount: 0,
    entries: [
      { signedAmount: 1000, createdAt: '2026-12-01T00:00:00.000Z' },
      { signedAmount: 500, createdAt: '2026-12-15T10:00:00.000Z' },
      { signedAmount: -150, createdAt: '2026-12-20T10:00:00.000Z' },
      // Imported adjustments use the bank's effective date, not when keyed.
      { signedAmount: -25, createdAt: '2027-01-03T10:00:00.000Z', effectiveAt: '2026-12-25T10:00:00.000Z' },
      { signedAmount: 900, createdAt: '2027-01-04T10:00:00.000Z' },
    ],
  });
  assert.deepEqual(result, { bookClosingBalance: 1325, reconciliationVariance: 0, status: 'reconciled' });
});

test('bank reconciliation requires resolved lines and flags excluded lines or balance differences', () => {
  const base = { statementClosingBalance: 100, periodEnd: '2026-12-31T23:59:59.999Z', entries: [{ signedAmount: 90, createdAt: '2026-12-01T00:00:00.000Z' }] };
  assert.throws(() => calculateStatementReconciliation({ ...base, unmatchedLineCount: 1 }), /unmatched statement lines/i);
  assert.equal(calculateStatementReconciliation({ ...base, excludedLineCount: 1 }).status, 'review');
  assert.equal(calculateStatementReconciliation({ ...base, excludedLineCount: 0 }).reconciliationVariance, 10);
  assert.equal(calculateStatementReconciliation({ ...base, excludedLineCount: 0 }).status, 'review');
});
