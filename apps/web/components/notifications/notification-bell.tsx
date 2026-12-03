'use client';

import { BellIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useSession } from '@/lib/auth/session';
import { Link } from '@/lib/i18n/navigation';
import { useUnreadCount } from '@/lib/notifications/queries';

/** The badge shows at most this number, then "99+". */
export const BADGE_MAX = 99;

/**
 * The notification bell in the app's banner (backlog P8-04, ADR-0070): a link to
 * `/{locale}/notifications` with the unread count as a badge in the locale's digits. The count is
 * polled every minute and on window focus (no websockets). Signed-in only; renders nothing until the
 * session is known.
 */
export function NotificationBell() {
  const t = useTranslations('notifications');
  const format = useFormatter();
  const session = useSession();
  const signedIn = session.data?.status === 'signed-in';
  const unread = useUnreadCount(signedIn);
  if (!signedIn) return null;
  const count = unread.data?.count ?? 0;
  const badge = count > BADGE_MAX ? `${format.number(BADGE_MAX)}+` : format.number(count);
  return (
    <Link
      href="/notifications"
      aria-label={t('bell', { count })}
      className="relative inline-flex size-11 items-center justify-center rounded-md border border-border bg-background text-text-primary outline-none hover:bg-surface-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50"
      data-notification-bell=""
      data-unread-count={count}
    >
      <BellIcon aria-hidden="true" className="size-5" />
      {count > 0 ? (
        <span
          aria-hidden="true"
          className="absolute -end-1 -top-1 inline-flex min-w-5 items-center justify-center rounded-full bg-accent px-1 text-xs leading-5 font-semibold text-accent-foreground tabular-nums"
          data-notification-badge=""
        >
          {badge}
        </span>
      ) : null}
    </Link>
  );
}
