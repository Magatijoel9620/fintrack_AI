import test from "node:test";
import assert from "node:assert/strict";
import { shouldSkipPlatformMetricsRefresh } from "../src/lib/server/cron-schedule-policy.mjs";

const NOW = 1_800_000_000_000;

test("throttles a recent healthy platform metrics refresh", () => {
  assert.equal(shouldSkipPlatformMetricsRefresh("healthy", NOW - 5 * 60_000, NOW), true);
});

test("retries a recent degraded platform metrics refresh", () => {
  assert.equal(shouldSkipPlatformMetricsRefresh("degraded", NOW - 5 * 60_000, NOW), false);
});

test("allows refresh after the successful-refresh throttle expires", () => {
  assert.equal(shouldSkipPlatformMetricsRefresh("healthy", NOW - 55 * 60_000, NOW), false);
});
