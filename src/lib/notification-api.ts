'use client';

import { auth } from '@/lib/firebase';
import { friendlyAppError } from '@/lib/app-errors.mjs';

type ApiErrorBody = { error?: string; message?: string; retryAfterSeconds?: number; previousRefreshSucceeded?: boolean };

export class NotificationApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfterSeconds?: number, readonly retryAfterHeader?: string | null, readonly previousRefreshSucceeded?: boolean) {
    super(message);
    this.name = 'NotificationApiError';
  }
}

export async function callNotificationApi<TResponse>(
  path: string,
  method: 'POST' | 'DELETE',
  payload: Record<string, unknown>,
): Promise<TResponse> {
  const user = auth?.currentUser;
  if (!user) throw new Error('Sign in again to manage notification settings.');
  let idToken: string;
  try {
    idToken = await user.getIdToken();
  } catch (error) {
    throw new Error(friendlyAppError(error, 'Your sign-in session could not be verified. Sign in again and retry.'));
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    throw new Error(friendlyAppError(error, 'FinAI could not reach its notification service. Check your connection and retry.'));
  }

  const body = await response.json().catch(() => ({})) as ApiErrorBody & TResponse;
  if (!response.ok) {
    const message = body.message ?? body.error ?? 'Notification service request failed.';
    throw new NotificationApiError(response.status, body.error ?? String(response.status), friendlyAppError(Object.assign(new Error(message), { code: body.error ?? String(response.status) }), 'FinAI could not update this notification setting. Try again.'), body.retryAfterSeconds, response.headers.get('Retry-After'), body.previousRefreshSucceeded);
  }
  return body;
}
