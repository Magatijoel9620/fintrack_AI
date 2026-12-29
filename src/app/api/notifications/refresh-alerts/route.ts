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
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'permission-denied') {
      return NextResponse.json({ error: code, message: 'This account does not own the business workspace.' }, { status: 403 });
    }
    if (code === 'resource-exhausted') {
      return NextResponse.json({ error: code, message: error instanceof Error ? error.message : 'Wait briefly before refreshing alerts again.' }, { status: 429 });
    }
    console.error('Manual business alert refresh failed', { code: code || 'unknown' });
    return NextResponse.json({ error: 'alert_refresh_failed', message: 'Business alerts could not be refreshed. Check the connection and retry.' }, { status: 500 });
  }
}
