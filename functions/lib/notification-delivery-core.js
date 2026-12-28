"use strict";
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
const MAX_NOTIFICATION_DELIVERY_ATTEMPTS = 5;
const PROVIDER_FINAL_EMAIL_STATES = new Set(['sent', 'delivered', 'delayed', 'failed', 'bounced', 'complained', 'suppressed']);
/** @param {number} attemptNumber */
function notificationRetryDelayMs(attemptNumber) {
    const index = Math.max(0, Math.min(RETRY_DELAYS_MS.length - 1, Math.floor(Number(attemptNumber) || 1) - 1));
    return RETRY_DELAYS_MS[index];
}
/** @param {number} status */
function isRetryableDeliveryHttpStatus(status) {
    return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}
/** @param {unknown} value */
function escapeEmailHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
}
/** @param {{title:string, message:string, actionUrl?:string, businessName?:string}} input */
function buildNotificationEmail(input) {
    const title = String(input.title || 'Business update').replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, 160) || 'Business update';
    const message = String(input.message || '').slice(0, 3000);
    const safeTitle = escapeEmailHtml(title);
    const safeMessage = escapeEmailHtml(message).replace(/\n/g, '<br>');
    const businessName = escapeEmailHtml(input.businessName || 'your business workspace');
    const actionUrl = typeof input.actionUrl === 'string' && /^https:\/\//i.test(input.actionUrl) ? input.actionUrl : '';
    const link = actionUrl
        ? `<p style="margin:24px 0 0"><a href="${escapeEmailHtml(actionUrl)}" style="display:inline-block;background:#6556c8;color:#fff;text-decoration:none;padding:12px 18px;border-radius:10px">Open FinAI</a></p>`
        : '';
    return {
        subject: `FinAI · ${title}`.slice(0, 180),
        text: `${title}\n\n${message}\n\n${input.businessName || 'Your business workspace'}${actionUrl ? `\n\nOpen FinAI: ${actionUrl}` : ''}`,
        html: `<!doctype html><html><body style="margin:0;background:#f5f5f9;font-family:Arial,sans-serif;color:#25243a"><div style="max-width:600px;margin:32px auto;padding:28px;background:#fff;border:1px solid #e6e4ef;border-radius:16px"><p style="margin:0 0 18px;color:#6556c8;font-weight:700;letter-spacing:.08em">FINAI</p><h1 style="font-size:22px;line-height:1.3;margin:0 0 12px">${safeTitle}</h1><p style="font-size:14px;line-height:1.7;color:#55536a">${safeMessage}</p><p style="font-size:12px;color:#77758a;margin-top:24px">${businessName}</p>${link}</div></body></html>`,
    };
}
/** @param {string} businessId @param {string} notificationId */
function notificationEmailIdempotencyKey(businessId, notificationId) {
    return `finai-notification-${businessId}-${notificationId}-email`.slice(0, 256);
}
/** @param {number} attemptNumber @param {number} nowMs */
function nextNotificationRetryAt(attemptNumber, nowMs = Date.now()) {
    return nowMs + notificationRetryDelayMs(attemptNumber);
}
/** @param {unknown} status */
function deliveryStatusIsTerminal(status) {
    return ['sent', 'delivered', 'disabled', 'not-configured', 'no-device', 'failed', 'delayed', 'bounced', 'complained', 'suppressed'].includes(String(status));
}
/** @param {unknown} channel @param {Record<string, unknown>|undefined|null} currentState @param {string} proposedStatus */
function resolveDeliveryChannelStatus(channel, currentState, proposedStatus) {
    const state = currentState && typeof currentState === 'object' ? currentState : {};
    if (channel === 'email' && state.providerEventAt && PROVIDER_FINAL_EMAIL_STATES.has(String(state.status)))
        return String(state.status);
    return proposedStatus;
}
/** @param {Record<string, unknown>|undefined|null} state @param {boolean} preferenceEnabled */
function canRetryNotificationDeliveryChannel(state, preferenceEnabled = false) {
    const current = state && typeof state === 'object' ? state : {};
    const status = String(current.status ?? '');
    // Provider-confirmed terminal email events require owner intervention at the
    // provider/account level; retrying the same idempotency key cannot resend it.
    if (current.providerEventAt && PROVIDER_FINAL_EMAIL_STATES.has(status))
        return false;
    if (status === 'disabled')
        return preferenceEnabled === true;
    return ['failed', 'retrying', 'not-configured', 'no-device'].includes(status);
}
module.exports = {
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
};
