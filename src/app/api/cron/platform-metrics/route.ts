import { createCronHandler } from "@/lib/server/cron-route-handler.mjs";
import { runPlatformMetricsCron } from "@/lib/server/cron-jobs";

export const runtime = "nodejs";
export const maxDuration = 25;

const handleCron = createCronHandler({
  jobName: "platform-metrics",
  failureCode: "platform_metrics_failed",
  logLabel: "Platform metrics",
  runJob: runPlatformMetricsCron,
});

export const GET = handleCron;
export const POST = handleCron;
