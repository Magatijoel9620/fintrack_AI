import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedCronRequest } from "@/lib/server/cron-auth.mjs";
import { runNotificationDeliveryCronBatch } from "@/lib/server/cron-jobs";

export const runtime = "nodejs";
export const maxDuration = 25;

async function handleCron(request: NextRequest) {
  if (!isAuthorizedCronRequest(request, process.env.CRON_SECRET)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const result = await runNotificationDeliveryCronBatch();
    return NextResponse.json({ ok: true, job: "notification-delivery", ...result });
  } catch (error) {
    console.error("Notification delivery cron failed", error instanceof Error ? error.message : "unknown");
    return NextResponse.json({ ok: false, error: "notification_delivery_failed" }, { status: 500 });
  }
}

export const GET = handleCron;
export const POST = handleCron;
