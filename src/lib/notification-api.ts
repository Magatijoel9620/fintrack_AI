'use client';

import { auth } from '@/lib/firebase';
import { friendlyAppError } from '@/lib/app-errors.mjs';

type ApiErrorBody = { error?: string; message?: string };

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
    const error = Object.assign(new Error(body.message ?? body.error ?? 'Notification service request failed.'), {
      code: body.error ?? String(response.status),
    });
    throw new Error(friendlyAppError(error, 'FinAI could not update this notification setting. Try again.'));
  }
  return body;
}
