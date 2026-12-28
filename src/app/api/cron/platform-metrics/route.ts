import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedCronRequest } from "@/lib/server/cron-auth.mjs";
import { runPlatformMetricsCron } from "@/lib/server/cron-jobs";

export const runtime = "nodejs";
export const maxDuration = 25;

export async function POST(request: NextRequest) {
  if (!isAuthorizedCronRequest(request, process.env.CRON_SECRET)) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const result = await runPlatformMetricsCron();
    return NextResponse.json({ ok: true, job: "platform-metrics", ...result });
  } catch (error) {
    console.error("Platform metrics cron failed", error instanceof Error ? error.message : "unknown");
    return NextResponse.json({ ok: false, error: "platform_metrics_failed" }, { status: 500 });
  }
}
