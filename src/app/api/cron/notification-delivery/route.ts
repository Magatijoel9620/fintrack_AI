import { createCronHandler } from "@/lib/server/cron-route-handler.mjs";
import { runNotificationDeliveryCronBatch } from "@/lib/server/cron-jobs";

export const runtime = "nodejs";
export const maxDuration = 25;

const handleCron = createCronHandler({
  jobName: "notification-delivery",
  failureCode: "notification_delivery_failed",
  logLabel: "Notification delivery",
  runJob: runNotificationDeliveryCronBatch,
});

export const GET = handleCron;
export const POST = handleCron;
