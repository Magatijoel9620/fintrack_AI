import test from 'node:test';
import assert from 'node:assert/strict';
import { getRateLimitDecision } from '../src/lib/rate-limit-policy.mjs';

const base = { exists: true, windowStartedAt: 1_000, count: 2, now: 2_000, windowMs: 60_000, limit: 3 };

test('rate limit allows requests below the per-window maximum', () => {
  assert.deepEqual(getRateLimitDecision(base), { allowed: true, reset: false, nextCount: 3 });
});

test('rate limit rejects requests at the configured maximum', () => {
  assert.deepEqual(getRateLimitDecision({ ...base, count: 3 }), { allowed: false, reset: false, nextCount: 3 });
});

test('rate limit starts a fresh window after expiry or clock rollback', () => {
  assert.deepEqual(getRateLimitDecision({ ...base, count: 3, now: 61_000 }), { allowed: true, reset: true, nextCount: 1 });
  assert.deepEqual(getRateLimitDecision({ ...base, count: 3, now: 500 }), { allowed: true, reset: true, nextCount: 1 });
});

test('missing or malformed limiter state starts safely at one request', () => {
  assert.deepEqual(getRateLimitDecision({ ...base, exists: false, windowStartedAt: Number.NaN, count: Number.NaN }), { allowed: true, reset: true, nextCount: 1 });
});
