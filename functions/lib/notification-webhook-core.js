"use strict";
const { createHmac, timingSafeEqual } = require('node:crypto');
const DEFAULT_TOLERANCE_SECONDS = 300;
/**
 * Verify Resend's Svix-compatible webhook signature against the exact raw body.
 * Supports key rotation (multiple v1 signatures) and rejects stale timestamps.
 *
 * @param {{id:string, timestamp:string, signature:string, rawBody:string, secret:string, nowSeconds?:number, toleranceSeconds?:number}} input
 */
function verifyResendWebhookSignature(input) {
    const id = String(input.id ?? '').trim();
    const timestamp = String(input.timestamp ?? '').trim();
    const signature = String(input.signature ?? '').trim();
    const rawBody = String(input.rawBody ?? '');
    const secret = String(input.secret ?? '').trim();
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(id) || !/^\d{1,12}$/.test(timestamp) || !signature || !rawBody || rawBody.length > 1024 * 1024 || !secret)
        return false;
    const timestampNumber = Number(timestamp);
    const nowSeconds = Number(input.nowSeconds ?? Math.floor(Date.now() / 1000));
    const tolerance = Math.max(30, Number(input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS));
    if (!Number.isFinite(timestampNumber) || Math.abs(nowSeconds - timestampNumber) > tolerance)
        return false;
    const encodedSecret = secret.startsWith('whsec_') ? secret.slice(6) : secret;
    let key;
    try {
        key = Buffer.from(encodedSecret, 'base64');
    }
    catch {
        return false;
    }
    if (key.length < 16)
        return false;
    const signedContent = `${id}.${timestamp}.${rawBody}`;
    const expected = createHmac('sha256', key).update(signedContent, 'utf8').digest();
    const candidates = signature.split(/\s+/).map((entry) => entry.split(',')).filter(([version, value]) => version === 'v1' && value);
    return candidates.some(([, value]) => {
        try {
            const received = Buffer.from(value, 'base64');
            return received.length === expected.length && timingSafeEqual(received, expected);
        }
        catch {
            return false;
        }
    });
}
/** @param {string} eventType */
function mapResendDeliveryEvent(eventType) {
    return ({
        'email.sent': 'sent',
        'email.delivered': 'delivered',
        'email.delivery_delayed': 'delayed',
        'email.bounced': 'bounced',
        'email.complained': 'complained',
        'email.failed': 'failed',
        'email.suppressed': 'suppressed',
    })[String(eventType)] ?? null;
}
module.exports = { verifyResendWebhookSignature, mapResendDeliveryEvent };
