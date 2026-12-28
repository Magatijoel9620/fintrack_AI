import { NextRequest, NextResponse } from "next/server";
import { handleResendWebhook } from "@/lib/server/cron-jobs";

export const runtime = "nodejs";
export const maxDuration = 25;

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > 1024 * 1024) {
    return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
  }
  const result = await handleResendWebhook({
    rawBody,
    id: request.headers.get("svix-id") ?? "",
    timestamp: request.headers.get("svix-timestamp") ?? "",
    signature: request.headers.get("svix-signature") ?? "",
  });
  return NextResponse.json(result.body, { status: result.status });
}
