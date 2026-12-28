import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mapResendDeliveryEvent, verifyResendWebhookSignature } from '../functions/src/notification-webhook-core.js';

function signedHeaders(body, secret, { id = 'msg_finai_123', timestamp = 1_800_000_000 } = {}) {
  const encodedKey = Buffer.from(secret).toString('base64');
  const rawSecret = Buffer.from(encodedKey, 'base64');
  const signature = createHmac('sha256', rawSecret).update(`${id}.${timestamp}.${body}`).digest('base64');
  return { id, timestamp: String(timestamp), signature: `v1,${signature}`, secret: `whsec_${encodedKey}` };
}

test('Resend webhook accepts a valid Svix signature over the exact raw body', () => {
  const body = '{"type":"email.delivered","data":{"email_id":"re_123"}}';
  const headers = signedHeaders(body, 'finai-webhook-signing-key-32-bytes');
  assert.equal(verifyResendWebhookSignature({ ...headers, rawBody: body, nowSeconds: 1_800_000_000 }), true);
});

test('Resend webhook rejects modified bodies, stale timestamps and missing headers', () => {
  const body = '{"type":"email.delivered"}';
  const headers = signedHeaders(body, 'finai-webhook-signing-key-32-bytes');
  assert.equal(verifyResendWebhookSignature({ ...headers, rawBody: `${body} `, nowSeconds: 1_800_000_000 }), false);
  assert.equal(verifyResendWebhookSignature({ ...headers, rawBody: body, nowSeconds: 1_800_000_400 }), false);
  assert.equal(verifyResendWebhookSignature({ ...headers, id: '', rawBody: body, nowSeconds: 1_800_000_000 }), false);
  assert.equal(verifyResendWebhookSignature({ ...headers, id: 'bad/id/path', rawBody: body, nowSeconds: 1_800_000_000 }), false);
});

test('Resend webhook accepts a matching current v1 signature among rotated signatures', () => {
  const body = '{"type":"email.bounced"}';
  const headers = signedHeaders(body, 'finai-webhook-signing-key-32-bytes');
  assert.equal(verifyResendWebhookSignature({ ...headers, signature: `v1,invalid v1,${headers.signature.slice(3)}`, rawBody: body, nowSeconds: 1_800_000_000 }), true);
});

test('Resend delivery events map to safe terminal and provider-pending statuses', () => {
  assert.equal(mapResendDeliveryEvent('email.delivered'), 'delivered');
  assert.equal(mapResendDeliveryEvent('email.delivery_delayed'), 'delayed');
  assert.equal(mapResendDeliveryEvent('email.bounced'), 'bounced');
  assert.equal(mapResendDeliveryEvent('email.complained'), 'complained');
  assert.equal(mapResendDeliveryEvent('email.suppressed'), 'suppressed');
  assert.equal(mapResendDeliveryEvent('email.opened'), null);
  assert.equal(mapResendDeliveryEvent('unknown.event'), null);
});
