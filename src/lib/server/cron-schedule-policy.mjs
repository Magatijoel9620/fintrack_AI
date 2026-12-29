const PLATFORM_METRICS_INTERVAL_MS = 55 * 60_000;

export function shouldSkipPlatformMetricsRefresh(lastStatus, lastRunAt, nowMillis) {
  return lastStatus === "healthy"
    && Number.isFinite(lastRunAt)
    && nowMillis - lastRunAt < PLATFORM_METRICS_INTERVAL_MS;
}
