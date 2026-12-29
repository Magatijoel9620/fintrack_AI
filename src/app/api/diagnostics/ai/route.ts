import { NextResponse } from 'next/server';
import { getAI, FINAI_GEMINI_MODEL, isGeminiConfigured } from '@/ai/genkit';
import { enforceAiRateLimit } from '@/lib/ai-security';
import { classifyAIProviderError, friendlyAppError } from '@/lib/app-errors.mjs';
import { requireRequestUid, RequestAuthError } from '@/lib/server/request-auth';

export const runtime = 'nodejs';
export const maxDuration = 25;

export async function POST(request: Request) {
  let uid: string;
  try {
    uid = await requireRequestUid(request);
  } catch (error) {
    if (error instanceof RequestAuthError) {
      return NextResponse.json({ ok: false, error: 'unauthenticated', message: error.message }, { status: 401 });
    }
    return NextResponse.json({ ok: false, error: 'authentication_unavailable', message: 'The secure sign-in service is temporarily unavailable.' }, { status: 503 });
  }

  try {
    await enforceAiRateLimit(uid, 'ai-diagnostic', 3, 5 * 60_000);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const limited = /request limit/i.test(message);
    if (!limited) console.error('FinAI AI diagnostic rate-limit storage failed');
    return NextResponse.json({
      ok: false,
      error: limited ? 'diagnostic_rate_limited' : 'diagnostic_storage_unavailable',
      message: limited
        ? friendlyAppError(error, 'AI diagnostics are temporarily rate-limited. Try again later.')
        : 'The AI diagnostic could not access its rate-limit service. Check the Firebase Admin configuration and retry.',
    }, { status: limited ? 429 : 503 });
  }

  if (!isGeminiConfigured()) {
    return NextResponse.json({
      ok: false,
      error: 'ai_not_configured',
      message: 'FinAI AI is not configured on the server. Add GOOGLE_GENAI_API_KEY to the Vercel Production environment and redeploy.',
    }, { status: 503 });
  }

  try {
    // A deliberately tiny live inference confirms that the deployed key,
    // provider access and configured model all work end-to-end.
    const response = await getAI().generate({ prompt: 'Reply with exactly the text FINAI_OK.' });
    if (!response.text?.trim()) throw new Error('Gemini returned an empty response during the connectivity check.');
    return NextResponse.json({
      ok: true,
      provider: 'Google Gemini',
      model: FINAI_GEMINI_MODEL,
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    const category = classifyAIProviderError(error);
    console.error('FinAI Gemini connectivity check failed', { code: category.code });
    return NextResponse.json({
      ok: false,
      error: category.code,
      message: friendlyAppError(error, 'FinAI could not connect to Google Gemini. Check the server AI configuration and retry.'),
    }, { status: category.status });
  }
}
