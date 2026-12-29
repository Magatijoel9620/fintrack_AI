import { getAuth } from 'firebase-admin/auth';
import { getFirebaseAdminApp } from '@/lib/firebase-admin';

export class RequestAuthError extends Error {
  readonly code = 'unauthenticated';
  constructor() {
    super('Sign in again to continue.');
    this.name = 'RequestAuthError';
  }
}

/** Verify a Firebase ID token supplied as an Authorization Bearer token. */
export async function requireRequestUid(request: Request): Promise<string> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match?.[1]) throw new RequestAuthError();

  const app = getFirebaseAdminApp('finai-authenticated-api');
  try {
    const decoded = await getAuth(app).verifyIdToken(match[1].trim(), true);
    return decoded.uid;
  } catch {
    throw new RequestAuthError();
  }
}
