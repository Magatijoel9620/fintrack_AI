import { NextResponse } from 'next/server';
import { getAI, FINAI_GEMINI_MODEL, configuredGeminiVariable, isGeminiConfigured } from '@/ai/genkit';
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

  const correlationId = crypto.randomUUID();
  const startedAt = Date.now();
  try {
    const ai = getAI();
    const response = await ai.generate({ prompt: 'Reply with exactly the text FINAI_GEMINI_OK.', abortSignal: AbortSignal.timeout(10_000), config: { maxOutputTokens: 32 } });
    if (!response.text?.trim()) throw Object.assign(new Error('Gemini returned an empty response.'), { code: 'empty-response' });
    console.info('FINAI_AI_DIAGNOSTIC', { correlationId, stage: 'generation', outcome: 'passed', elapsedMs: Date.now() - startedAt, keyVariable: configuredGeminiVariable() });
    return NextResponse.json({ ok: true, provider: 'googleai', model: FINAI_GEMINI_MODEL, checks: { configuration: 'passed', provider_authentication: 'passed', model_access: 'passed', generation: 'passed' }, correlationId, elapsedMs: Date.now() - startedAt });
  } catch (error) {
    const category = classifyAIProviderError(error);
    const stage = category.code === 'ai_genkit_error' ? 'genkit_initialization' : 'provider_generation';
    console.error('FINAI_AI_DIAGNOSTIC', { correlationId, stage, category: category.code, elapsedMs: Date.now() - startedAt, keyVariable: configuredGeminiVariable() });
    return NextResponse.json({ ok: false, error: category.code, stage, message: friendlyAppError(Object.assign(error instanceof Error ? error : new Error('AI diagnostic failed.'), { code: category.code }), 'FinAI could not connect to Google Gemini. Check the server AI configuration and retry.'), correlationId, elapsedMs: Date.now() - startedAt }, { status: category.status });
  }
}
