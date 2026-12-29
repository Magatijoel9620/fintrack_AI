import test from 'node:test';
import assert from 'node:assert/strict';
import { friendlyAppError, classifyAIProviderError } from '../src/lib/app-errors.mjs';

test('FCM browser token subscription failure gives project-specific setup guidance', () => {
  const message = friendlyAppError({ code: 'messaging/token-subscribe-failed', message: 'Request is missing required authentication credential.' });
  assert.match(message, /FCM Registration API/);
  assert.match(message, /fintrack-ai-d0120/);
  assert.match(message, /VAPID key/);
  assert.match(message, /Firebase Installations API/);
});

test('unauthenticated notification APIs request a fresh sign-in', () => {
  assert.match(friendlyAppError({ code: 'unauthenticated' }), /Sign in again/);
});

test('unknown callable internals fail closed with backend guidance', () => {
  assert.match(friendlyAppError({ code: 'functions/internal', message: 'internal[0]' }), /secure backend/);
});

test('AI configuration errors identify the required server-side key', () => {
  assert.match(friendlyAppError(new Error('Gemini API key is not configured on the server.')), /GOOGLE_GENAI_API_KEY/);
});

test('AI quota and model failures receive distinct safe explanations', () => {
  assert.match(friendlyAppError(new Error('RESOURCE_EXHAUSTED: quota exceeded')), /quota/);
  assert.match(friendlyAppError(new Error('Model not found: gemini-unknown')), /model is not available/);
});

test('provider classification selects actionable HTTP statuses', () => {
  assert.deepEqual(classifyAIProviderError(new Error('API key not valid')), { code: 'ai_invalid_credentials', status: 503 });
  assert.deepEqual(classifyAIProviderError(Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' })), { code: 'ai_provider_unreachable', status: 503 });
  assert.deepEqual(classifyAIProviderError(Object.assign(new Error('request deadline exceeded'), { code: 'deadline-exceeded' })), { code: 'ai_provider_timeout', status: 504 });
  assert.deepEqual(classifyAIProviderError(Object.assign(new Error('rate limited'), { code: '429' })), { code: 'ai_quota_exceeded', status: 429 });
  assert.deepEqual(classifyAIProviderError(Object.assign(new Error('unauthenticated'), { code: 'UNAUTHENTICATED' })), { code: 'ai_invalid_credentials', status: 503 });
  assert.deepEqual(classifyAIProviderError(Object.assign(new Error('API key rejected'), { code: 'PERMISSION_DENIED' })), { code: 'ai_invalid_credentials', status: 503 });
  assert.deepEqual(classifyAIProviderError(new Error('RESOURCE_EXHAUSTED quota')), { code: 'ai_quota_exceeded', status: 429 });
  assert.deepEqual(classifyAIProviderError(new Error('model not found')), { code: 'ai_model_unavailable', status: 503 });
});

test('error presentation never echoes common secret formats', () => {
  // Build synthetic values from fragments so public test source does not itself
  // resemble a live credential to repository secret scanners.
  const secrets = [
    ['AI', 'za', '0123456789012345678901234567890123'].join(''),
    ['wh', 'sec_', 'abcdefghijklmnopqrstuvwxyz123456'].join(''),
    ['re', '_', 'abcdefghijklmnopqrstuvwxyz123456'].join(''),
    ['Bear', 'er ', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIn0.signature'].join(''),
  ];
  for (const secret of secrets) {
    const message = friendlyAppError(new Error(`Provider failed using ${secret}`), 'Safe fallback');
    assert.equal(message, 'Safe fallback');
  }
});
