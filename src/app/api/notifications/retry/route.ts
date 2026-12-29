import { NextResponse } from 'next/server';
import { runNotificationDeliveryRetry } from '@/lib/server/cron-jobs';
import { requireRequestUid, RequestAuthError } from '@/lib/server/request-auth';

export const runtime = 'nodejs';
export const maxDuration = 25;

function apiError(error: string, message: string, status: number) {
  return NextResponse.json({ error, message }, { status });
}

export async function POST(request: Request) {
  let uid: string;
  try {
    uid = await requireRequestUid(request);
  } catch (error) {
    if (error instanceof RequestAuthError) return apiError('unauthenticated', error.message, 401);
    console.error('Notification retry authentication setup failed');
    return apiError('authentication_unavailable', 'The secure sign-in service is temporarily unavailable.', 503);
  }

  let body: Record<string, unknown>;
  try {
    const raw = await request.text();
    if (Buffer.byteLength(raw, 'utf8') > 8_192) return apiError('payload_too_large', 'The retry request is too large.', 413);
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return apiError('invalid_payload', 'The retry request is invalid.', 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return apiError('invalid_json', 'The retry request is not valid JSON.', 400);
  }

  const notificationId = typeof body.notificationId === 'string' ? body.notificationId.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(notificationId)) {
    return apiError('invalid_notification_id', 'The notification reference is invalid.', 400);
  }

  try {
    const result = await runNotificationDeliveryRetry(uid, notificationId);
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'permission-denied') return apiError(code, 'This account does not own the business workspace.', 403);
    if (code === 'not-found') return apiError(code, 'The notification no longer exists.', 404);
    if (code === 'resource-exhausted') return apiError(code, error instanceof Error ? error.message : 'Wait before retrying this notification.', 429);
    if (code === 'failed-precondition') return apiError(code, error instanceof Error ? error.message : 'This delivery is not currently retryable.', 409);
    console.error('Notification delivery retry failed', { code: code || 'unknown' });
    return apiError('delivery_retry_failed', 'FinAI could not retry this notification. Check the delivery configuration and try again.', 500);
  }
}
