export function getRateLimitDecision(input: {
  exists: boolean;
  windowStartedAt: number;
  count: number;
  now: number;
  windowMs: number;
  limit: number;
}): { allowed: boolean; reset: boolean; nextCount: number };
