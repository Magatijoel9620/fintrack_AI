import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { Timestamp, getFirestore } from 'firebase-admin/firestore';
import { getFirebaseAdminApp } from '@/lib/firebase-admin';
import { requireRequestUid, RequestAuthError } from '@/lib/server/request-auth';

export const runtime = 'nodejs';
export const maxDuration = 15;
const MAX_PUSH_DEVICES_PER_OWNER = 20;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

function apiError(code: string, message: string, status: number) {
  return NextResponse.json({ error: code, message }, { status });
}

async function authorize(request: Request): Promise<string | NextResponse> {
  try {
    return await requireRequestUid(request);
  } catch (error) {
    if (error instanceof RequestAuthError) return apiError('unauthenticated', error.message, 401);
    console.error('Push-device API authentication setup failed');
    return apiError('authentication_unavailable', 'The secure sign-in service is temporarily unavailable.', 503);
  }
}

async function readBody(request: Request): Promise<Record<string, unknown> | NextResponse> {
  try {
    const raw = await request.text();
    if (Buffer.byteLength(raw, 'utf8') > 16_384) return apiError('payload_too_large', 'The device registration request is too large.', 413);
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return apiError('invalid_payload', 'The device registration request is invalid.', 400);
    return value as Record<string, unknown>;
  } catch {
    return apiError('invalid_json', 'The device registration request is not valid JSON.', 400);
  }
}

async function getOwnedBusiness(uid: string) {
  const app = getFirebaseAdminApp('finai-push-device-api');
  const firestore = getFirestore(app);
  const businessRef = firestore.doc(`businesses/${uid}`);
  const businessSnapshot = await businessRef.get();
  const business = businessSnapshot.data();
  if (!businessSnapshot.exists || business?.id !== uid || business?.ownerId !== uid) return null;
  return { firestore, businessRef };
}

export async function POST(request: Request) {
  const uid = await authorize(request);
  if (uid instanceof NextResponse) return uid;
  const body = await readBody(request);
  if (body instanceof NextResponse) return body;

  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
  if (token.length < 80 || token.length > 4096) return apiError('invalid_token', 'The push registration token is invalid.', 400);
  if (!DEVICE_ID_PATTERN.test(deviceId)) return apiError('invalid_device_id', 'The device identifier is invalid.', 400);
  if (body.platform !== 'web') return apiError('unsupported_platform', 'Unsupported notification device platform.', 400);

  try {
    const owned = await getOwnedBusiness(uid);
    if (!owned) return apiError('permission-denied', 'This account does not own the business workspace.', 403);
    const { firestore, businessRef } = owned;
    const devicesRef = businessRef.collection('notificationDevices');
    const tokenId = createHash('sha256').update(token).digest('hex');
    const deviceRef = devicesRef.doc(tokenId);
    const deviceCount = await firestore.runTransaction(async (transaction) => {
      const [existingDevice, allDevices, previousForDevice] = await Promise.all([
        transaction.get(deviceRef),
        transaction.get(devicesRef.limit(MAX_PUSH_DEVICES_PER_OWNER + 1)),
        transaction.get(devicesRef.where('deviceId', '==', deviceId)),
      ]);
      if (!existingDevice.exists && allDevices.size >= MAX_PUSH_DEVICES_PER_OWNER) {
        const error = new Error('This workspace already has the maximum number of registered push devices. Remove an old device first.') as Error & { code?: string };
        error.code = 'resource-exhausted';
        throw error;
      }
      const now = Timestamp.now();
      transaction.set(deviceRef, {
        businessId: uid,
        token,
        deviceId,
        platform: 'web',
        userAgent: typeof body.userAgent === 'string' ? body.userAgent.slice(0, 300) : '',
        createdAt: existingDevice.data()?.createdAt ?? now,
        updatedAt: now,
        lastSeenAt: now,
      }, { merge: true });
      const stale = previousForDevice.docs.filter((document) => document.id !== tokenId);
      stale.forEach((document) => transaction.delete(document.ref));
      return allDevices.size + (existingDevice.exists ? 0 : 1) - stale.length;
    });
    return NextResponse.json({ registered: true, deviceCount });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'resource-exhausted') return apiError(code, error instanceof Error ? error.message : 'The device limit has been reached.', 429);
    console.error('Push-device registration failed', { code: code || 'unknown' });
    return apiError('device_registration_failed', 'This browser could not be registered. Check the server configuration and retry.', 500);
  }
}

export async function DELETE(request: Request) {
  const uid = await authorize(request);
  if (uid instanceof NextResponse) return uid;
  const body = await readBody(request);
  if (body instanceof NextResponse) return body;
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
  if (!DEVICE_ID_PATTERN.test(deviceId)) return apiError('invalid_device_id', 'The device identifier is invalid.', 400);

  try {
    const owned = await getOwnedBusiness(uid);
    if (!owned) return apiError('permission-denied', 'This account does not own the business workspace.', 403);
    const devices = await owned.businessRef.collection('notificationDevices').where('deviceId', '==', deviceId).get();
    if (!devices.empty) {
      const batch = owned.firestore.batch();
      devices.docs.forEach((device) => batch.delete(device.ref));
      await batch.commit();
    }
    return NextResponse.json({ unregistered: true, removed: devices.size });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    console.error('Push-device removal failed', { code: code || 'unknown' });
    return apiError('device_removal_failed', 'This browser could not be removed from push delivery. Retry or contact support.', 500);
  }
}
