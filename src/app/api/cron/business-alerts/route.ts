import { createCronHandler } from "@/lib/server/cron-route-handler.mjs";
import { runBusinessAlertsCronBatch } from "@/lib/server/cron-jobs";

export const runtime = "nodejs";
export const maxDuration = 25;

const handleCron = createCronHandler({
  jobName: "business-alerts",
  failureCode: "business_alerts_failed",
  logLabel: "Business alert",
  runJob: runBusinessAlertsCronBatch,
});

export const GET = handleCron;
export const POST = handleCron;
