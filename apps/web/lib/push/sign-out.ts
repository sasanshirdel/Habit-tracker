import { api } from '@/lib/api/api';
import { currentPushSubscription } from './client';

/**
 * Before sign-out: removes this browser's subscription from the server and the push service.
 * Best effort and bounded — the API also stops pushing to a session that ended.
 */
export async function unsubscribePushBeforeSignOut(timeoutMs = 3000): Promise<void> {
  const work = (async () => {
    const subscription = await currentPushSubscription();
    if (!subscription) return;
    await api
      .post<void>('/push/subscriptions/unsubscribe', { endpoint: subscription.endpoint })
      .catch(() => undefined);
    await subscription.unsubscribe().catch(() => false);
  })().catch(() => undefined);
  await Promise.race([work, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
}
