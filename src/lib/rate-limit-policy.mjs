/** Pure fixed-window policy used by the Firestore-backed AI request limiter. */
export function getRateLimitDecision({ exists, windowStartedAt, count, now, windowMs, limit }) {
  const startedAt = Number.isFinite(windowStartedAt) ? windowStartedAt : 0;
  const currentCount = Number.isSafeInteger(count) && count >= 0 ? count : 0;
  const reset = !exists || !Number.isFinite(windowStartedAt)
    || now - startedAt >= windowMs || now < startedAt;

  if (reset) return { allowed: true, reset: true, nextCount: 1 };
  if (currentCount >= limit) return { allowed: false, reset: false, nextCount: currentCount };
  return { allowed: true, reset: false, nextCount: currentCount + 1 };
}
