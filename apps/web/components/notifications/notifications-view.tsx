'use client';

import type { AppNotification } from '@habit/shared-types';
import { Button, Skeleton, toast } from '@habit/ui';
import { BellOffIcon, CheckCheckIcon, CheckIcon, SettingsIcon, XIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { QueryError } from '@/components/status/query-error';
import { useDateDisplay } from '@/lib/account/preferences';
import { Link } from '@/lib/i18n/navigation';
import {
  useDismissNotification,
  useMarkAllRead,
  useMarkRead,
  useNotifications,
} from '@/lib/notifications/queries';

const ROW_BUTTON = 'min-h-11 min-w-11';

/**
 * Text of a notification in the reader's language: the stored message keys are looked up under
 * `notifications.templates`; a key this version of the app does not know shows a generic title
 * (never the raw key).
 */
export function useNotificationText() {
  const t = useTranslations('notifications');
  return (n: AppNotification) => {
    const title = `templates.${n.titleKey}`;
    const body = n.bodyKey === null ? null : `templates.${n.bodyKey}`;
    return {
      title: t.has(title as never) ? t(title as never, n.params as never) : t('fallbackTitle'),
      body: body !== null && t.has(body as never) ? t(body as never, n.params as never) : null,
    };
  };
}

function NotificationItem({ n }: { n: AppNotification }) {
  const t = useTranslations('notifications');
  const format = useFormatter();
  const display = useDateDisplay();
  const text = useNotificationText()(n);
  const markRead = useMarkRead();
  const dismiss = useDismissNotification();
  const unread = n.readAt === null;

  async function onDismiss() {
    try {
      await dismiss.mutateAsync(n.id);
      toast({ title: t('dismissed'), variant: 'success' });
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    }
  }
  async function onRead() {
    try {
      await markRead.mutateAsync(n.id);
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    }
  }

  return (
    <li
      className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4 sm:flex-row sm:items-start"
      data-notification-item={n.id}
      data-read={unread ? 'false' : 'true'}
    >
      <div className="flex min-w-0 grow flex-col gap-1">
        <p className="flex items-center gap-2 text-text-primary">
          {unread ? (
            <span className="size-2 shrink-0 rounded-full bg-accent" aria-hidden="true" />
          ) : null}
          <span className={unread ? 'font-semibold' : 'font-medium'}>{text.title}</span>
          {unread ? <span className="sr-only">{t('unread')}</span> : null}
        </p>
        {text.body ? <p className="text-sm text-text-secondary">{text.body}</p> : null}
        <p className="text-xs text-text-secondary">
          <time dateTime={n.createdAt}>
            {format.dateTime(new Date(n.createdAt), {
              dateStyle: 'medium',
              timeStyle: 'short',
              timeZone: display.timeZone,
              calendar: display.calendar,
            })}
          </time>
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {n.link ? (
          <Button asChild variant="secondary" className={ROW_BUTTON}>
            <Link
              href={n.link}
              onClick={() => {
                if (unread) markRead.mutate(n.id);
              }}
              data-notification-open=""
            >
              {t('open')}
            </Link>
          </Button>
        ) : null}
        {unread ? (
          <Button
            type="button"
            variant="outline"
            className={ROW_BUTTON}
            onClick={() => void onRead()}
            disabled={markRead.isPending}
            data-notification-mark-read=""
          >
            <CheckIcon aria-hidden="true" />
            {t('markRead')}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          className={ROW_BUTTON}
          aria-label={t('dismissLabel', { title: text.title })}
          onClick={() => void onDismiss()}
          disabled={dismiss.isPending}
          data-notification-dismiss=""
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
    </li>
  );
}

/**
 * The notification centre at `/{locale}/notifications` (backlog P8-04, ADR-0070): newest first,
 * All / Unread, mark one or all read, dismiss, "Load more" (cursor pages), and an empty state.
 */
export function NotificationsView() {
  const t = useTranslations('notifications');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const list = useNotifications(unreadOnly);
  const markAll = useMarkAllRead();

  const pages = list.data?.pages ?? [];
  const items = pages.flatMap((p) => p.data);
  const unreadCount = pages[0]?.unreadCount ?? 0;

  async function onMarkAll() {
    try {
      await markAll.mutateAsync();
      toast({ title: t('allRead'), variant: 'success' });
    } catch {
      toast({ title: t('failed'), variant: 'error' });
    }
  }

  return (
    <section className="flex flex-col gap-4" aria-label={t('title')} data-notifications-view="">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-2" role="group" aria-label={t('filter')}>
          <Button
            type="button"
            variant={unreadOnly ? 'outline' : 'secondary'}
            className="min-h-11"
            aria-pressed={!unreadOnly}
            onClick={() => setUnreadOnly(false)}
            data-notification-filter="all"
          >
            {t('all')}
          </Button>
          <Button
            type="button"
            variant={unreadOnly ? 'secondary' : 'outline'}
            className="min-h-11"
            aria-pressed={unreadOnly}
            onClick={() => setUnreadOnly(true)}
            data-notification-filter="unread"
          >
            {t('unreadOnly')}
          </Button>
        </div>
        <div className="ms-auto flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={unreadCount === 0 || markAll.isPending}
            onClick={() => void onMarkAll()}
            data-notification-read-all=""
          >
            <CheckCheckIcon aria-hidden="true" />
            {t('markAllRead')}
          </Button>
          <Button asChild variant="ghost" className="min-h-11">
            <Link href="/settings/notifications" data-notification-settings-link="">
              <SettingsIcon aria-hidden="true" />
              {t('preferencesLink')}
            </Link>
          </Button>
        </div>
      </div>

      {list.isError ? (
        <QueryError error={list.error} onRetry={() => void list.refetch()} />
      ) : !list.data ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : items.length === 0 ? (
        <div
          className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-8 text-center"
          data-notifications-empty=""
        >
          <BellOffIcon aria-hidden="true" className="size-8 text-text-secondary" />
          <p className="font-medium text-text-primary">
            {unreadOnly ? t('emptyUnread') : t('empty')}
          </p>
          <p className="text-sm text-text-secondary">{t('emptyHint')}</p>
        </div>
      ) : (
        <>
          <ul className="flex flex-col gap-3" data-notification-list="">
            {items.map((n) => (
              <NotificationItem key={n.id} n={n} />
            ))}
          </ul>
          {list.hasNextPage ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 self-center"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              {t('loadMore')}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
