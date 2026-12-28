import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedCronRequest } from "@/lib/server/cron-auth.mjs";
import { runBusinessAlertsCronBatch } from "@/lib/server/cron-jobs";

export const runtime = "nodejs";
export const maxDuration = 25;

export async function POST(request: NextRequest) {
  if (!isAuthorizedCronRequest(request, process.env.CRON_SECRET)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const result = await runBusinessAlertsCronBatch();
    return NextResponse.json({ ok: true, job: "business-alerts", ...result });
  } catch (error) {
    console.error("Business alert cron failed", error instanceof Error ? error.message : "unknown");
    return NextResponse.json({ ok: false, error: "business_alerts_failed" }, { status: 500 });
  }
}
