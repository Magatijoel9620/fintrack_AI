import { getFirestore, Timestamp } from 'firebase-admin/firestore';
export { isValidImageDataUri } from '@/lib/image-input.mjs';
import { getFirebaseAdminApp } from '@/lib/firebase-admin';
import { getRateLimitDecision } from '@/lib/rate-limit-policy.mjs';

/**
 * Distributed per-user/action rate limiting. A Firestore transaction makes
 * increments safe across concurrent serverless instances; Admin SDK writes
 * bypass client rules, while the collection remains inaccessible to clients.
 */
export async function enforceAiRateLimit(
  uid: string,
  action: 'inventory' | 'advisor' | 'spending' | 'receipt-scan' | 'invoice-scan' | 'ai-diagnostic',
  limit = 10,
  windowMs = 60_000,
): Promise<void> {
  const app = getFirebaseAdminApp('ai-rate-limit-admin');
  const firestore = getFirestore(app);
  const ref = firestore.collection('__serverRateLimits').doc(`${uid}_${action}`);
  const now = Date.now();

  await firestore.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    const data = snapshot.data();
    const startedAt = data?.windowStartedAt instanceof Timestamp
      ? data.windowStartedAt.toMillis()
      : Number.NaN;
    const decision = getRateLimitDecision({
      exists: snapshot.exists,
      windowStartedAt: startedAt,
      count: data?.count,
      now,
      windowMs,
      limit,
    });

    if (!decision.allowed) {
      throw new Error('You have reached the request limit. Please wait a minute and try again.');
    }

    if (decision.reset) {
      transaction.set(ref, {
        uid,
        action,
        count: decision.nextCount,
        windowStartedAt: Timestamp.fromMillis(now),
        updatedAt: Timestamp.fromMillis(now),
      });
      return;
    }

    transaction.update(ref, {
      count: decision.nextCount,
      updatedAt: Timestamp.fromMillis(now),
    });
  });
}
