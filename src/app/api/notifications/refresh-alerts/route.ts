import { NextResponse } from 'next/server';
import { requireRequestUid, RequestAuthError } from '@/lib/server/request-auth';
import { runManualBusinessAlertRefresh } from '@/lib/server/cron-jobs';

export const runtime = 'nodejs';
export const maxDuration = 25;

export async function POST(request: Request) {
  let uid: string;
  try {
    uid = await requireRequestUid(request);
  } catch (error) {
    if (error instanceof RequestAuthError) {
      return NextResponse.json({ error: 'unauthenticated', message: error.message }, { status: 401 });
    }
    console.error('Manual alert refresh authentication setup failed');
    return NextResponse.json({ error: 'authentication_unavailable', message: 'The secure sign-in service is temporarily unavailable.' }, { status: 503 });
  }

  try {
    const result = await runManualBusinessAlertRefresh(uid);
    return NextResponse.json({ ok: true, job: 'business-alert-refresh', ...result, message: result.createdCount ? 'New business alerts were generated.' : 'Business signals are up to date.' });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'permission-denied') {
      return NextResponse.json({ error: code, message: 'This account does not own the business workspace.' }, { status: 403 });
    }
    if (code === 'resource-exhausted') {
      const retryAfterSeconds = Number((error as { retryAfterSeconds?: unknown }).retryAfterSeconds) || 1;
      const previousRefreshSucceeded = (error as { previousRefreshSucceeded?: unknown }).previousRefreshSucceeded === true;
      return NextResponse.json({ ok: false, error: code, message: error instanceof Error ? error.message : 'Wait briefly before refreshing alerts again.', retryAfterSeconds, previousRefreshSucceeded }, { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } });
    }
    const correlationId = crypto.randomUUID();
    console.error('Manual business alert refresh failed', { correlationId, code: code || 'unknown' });
    return NextResponse.json({ ok: false, error: 'alert_refresh_failed', message: 'Business alerts could not be refreshed. Please retry.', correlationId }, { status: 500 });
  }
}
