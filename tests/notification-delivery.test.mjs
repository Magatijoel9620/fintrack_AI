import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_NOTIFICATION_DELIVERY_ATTEMPTS,
  notificationRetryDelayMs,
  isRetryableDeliveryHttpStatus,
  escapeEmailHtml,
  buildNotificationEmail,
  notificationEmailIdempotencyKey,
  nextNotificationRetryAt,
  deliveryStatusIsTerminal,
  resolveDeliveryChannelStatus,
  canRetryNotificationDeliveryChannel,
} from '../functions/src/notification-delivery-core.js';

test('notification retries use bounded exponential-style backoff', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 8].map(notificationRetryDelayMs), [60_000, 300_000, 900_000, 3_600_000, 3_600_000, 3_600_000]);
  assert.equal(MAX_NOTIFICATION_DELIVERY_ATTEMPTS, 5);
  assert.equal(nextNotificationRetryAt(2, 1000), 301_000);
});

test('delivery retries transient and rate-limit HTTP errors but not permanent validation errors', () => {
  assert.equal(isRetryableDeliveryHttpStatus(429), true);
  assert.equal(isRetryableDeliveryHttpStatus(503), true);
  assert.equal(isRetryableDeliveryHttpStatus(400), false);
  assert.equal(isRetryableDeliveryHttpStatus(401), false);
});

test('email templates escape HTML and include only validated HTTPS action links', () => {
  const content = buildNotificationEmail({ title: '<urgent>', message: '<script>alert(1)</script>', businessName: 'A & B', actionUrl: 'javascript:alert(1)' });
  assert.match(content.html, /&lt;urgent&gt;/);
  assert.doesNotMatch(content.html, /<script>/);
  assert.doesNotMatch(content.html, /javascript:/);
  assert.match(content.text, /<script>alert\(1\)<\/script>/);
});

test('notification email has deterministic idempotency key under provider length limit', () => {
  const key = notificationEmailIdempotencyKey('owner-123', 'notification-456');
  assert.equal(key, notificationEmailIdempotencyKey('owner-123', 'notification-456'));
  assert.ok(key.length <= 256);
});

test('delivery terminal states are not retried automatically', () => {
  for (const status of ['sent', 'delivered', 'disabled', 'not-configured', 'no-device', 'failed', 'delayed', 'bounced', 'complained', 'suppressed']) assert.equal(deliveryStatusIsTerminal(status), true);
  assert.equal(deliveryStatusIsTerminal('retrying'), false);
});


test('provider-confirmed email status wins over a late send-worker completion', () => {
  const delivered = { status: 'delivered', providerEventAt: 1_800_000_000_000 };
  const bounced = { status: 'bounced', providerEventAt: 1_800_000_000_000 };
  assert.equal(resolveDeliveryChannelStatus('email', delivered, 'sent'), 'delivered');
  assert.equal(resolveDeliveryChannelStatus('email', bounced, 'retrying'), 'bounced');
  assert.equal(resolveDeliveryChannelStatus('push', delivered, 'sent'), 'sent');
  assert.equal(resolveDeliveryChannelStatus('email', { status: 'sending' }, 'sent'), 'sent');
});

test('manual delivery retry respects current opt-in and provider-final email states', () => {
  assert.equal(canRetryNotificationDeliveryChannel({ status: 'disabled' }, false), false);
  assert.equal(canRetryNotificationDeliveryChannel({ status: 'disabled' }, true), true);
  assert.equal(canRetryNotificationDeliveryChannel({ status: 'failed', attempts: 3 }, false), true);
  assert.equal(canRetryNotificationDeliveryChannel({ status: 'bounced', providerEventAt: 123 }, true), false);
  assert.equal(canRetryNotificationDeliveryChannel({ status: 'failed', providerEventAt: 123 }, true), false);
});
