'use client';

import { Button, Popover, PopoverContent, PopoverTrigger, toast } from '@habit/ui';
import { useQueryClient } from '@tanstack/react-query';
import { CloudAlertIcon, CloudUploadIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useEffect, useId } from 'react';
import { useErrorMessage } from '@/lib/api/error-messages';
import { ApiError, type ErrorCode } from '@/lib/api/errors';
import { useSession } from '@/lib/auth/session';
import { offlineSync, useOfflineState } from '@/lib/offline/client';
import type { OfflineOp } from '@/lib/offline/store';

/** While writes wait (and the browser is online), replay is tried this often. */
export const REPLAY_INTERVAL_MS = 30_000;

/** The reads a replayed write can change. */
const SYNCED_KEYS = [['habits'], ['tasks'], ['captures'], ['goals', 'links']] as const;

function useOfflineLifecycle() {
  const queryClient = useQueryClient();
  const t = useTranslations('offlineSync');
  const session = useSession();
  const userId = session.data?.status === 'signed-in' ? session.data.user.id : null;
  const signedOut = session.data?.status === 'signed-out';

  // The session decides whose storage is open: attach on a confirmed session, close otherwise.
  useEffect(() => {
    if (userId) {
      void offlineSync
        .attach(userId)
        .then(() => (navigator.onLine ? offlineSync.replay() : null))
        .catch(() => undefined);
    } else if (signedOut) {
      void offlineSync.detach().catch(() => undefined);
    }
  }, [userId, signedOut]);

  // Replay triggers: back online (backoff reset), focus / visible again, and an interval.
  useEffect(() => {
    if (!userId) return;
    const kick = (reset = false) => {
      if (!navigator.onLine) return;
      void offlineSync.replay({ reset }).catch(() => undefined);
    };
    const onOnline = () => kick(true);
    const onFocus = () => kick();
    const onVisible = () => {
      if (document.visibilityState === 'visible') kick();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(() => {
      if (offlineSync.getState().pending > 0) kick();
    }, REPLAY_INTERVAL_MS);
    const stopSynced = offlineSync.onSynced((result) => {
      for (const queryKey of SYNCED_KEYS) void queryClient.invalidateQueries({ queryKey });
      if (result.sent > 0)
        toast({ title: t('synced', { count: result.sent }), variant: 'success' });
      // P8-03 (ADR-0069): a task changed elsewhere — never overwritten silently.
      if (result.conflicts > 0)
        toast({ title: t('conflicts', { count: result.conflicts }), variant: 'error' });
    });
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
      stopSynced();
    };
  }, [userId, queryClient, t]);

  return userId;
}

function OpLabel({ op }: { op: OfflineOp }) {
  const t = useTranslations('offlineSync');
  const tTasks = useTranslations('tasks');
  const format = useFormatter();
  switch (op.type) {
    case 'habit.checkIn':
      return t('opHabitCheckIn', {
        day: format.dateTime(new Date(`${op.payload.date}T00:00:00Z`), {
          dateStyle: 'medium',
          timeZone: 'UTC',
        }),
      });
    case 'task.setStatus':
      return t('opTaskStatus', { status: tTasks(`statuses.${op.payload.status}` as never) });
    case 'capture.create':
      return t('opCaptureCreate');
  }
}

/**
 * The offline queue's indicator in the app's banner (backlog P8-02, ADR-0068): how many writes
 * wait on this device and which ones the server refused, each with Retry and Discard; since P8-03
 * (ADR-0069) also task changes that conflict with an edit made elsewhere, each with "Keep server"
 * and "Apply mine". Also owns
 * the offline layer's lifecycle — which user's storage is open, and when the queue is replayed.
 * Renders nothing while the queue is empty.
 */
export function SyncStatus() {
  const t = useTranslations('offlineSync');
  const format = useFormatter();
  const errorMessage = useErrorMessage();
  const titleId = useId();
  const userId = useOfflineLifecycle();
  const tTasks = useTranslations('tasks');
  const { pending, failed, conflicts, paused } = useOfflineState();

  const attention = failed.length + conflicts.length;
  if (!userId || (pending === 0 && attention === 0)) return null;
  const Icon = attention > 0 ? CloudAlertIcon : CloudUploadIcon;
  const statusName = (status: string) => tTasks(`statuses.${status}` as never);

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="h-11 min-w-11 gap-1.5 px-3"
          aria-label={t('status', { pending, failed: attention })}
          data-offline-status=""
          data-offline-pending={pending}
          data-offline-failed={failed.length}
          data-offline-conflicts={conflicts.length}
        >
          <Icon aria-hidden="true" className={attention > 0 ? 'text-danger' : undefined} />
          <span className="tabular-nums">{format.number(pending > 0 ? pending : attention)}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-labelledby={titleId}
        className="flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-3"
        data-offline-panel=""
      >
        <div className="flex flex-col gap-1">
          <h2 id={titleId} className="font-medium text-text-primary">
            {t('title')}
          </h2>
          <p className="text-sm text-text-secondary">{t('description')}</p>
        </div>
        <p className="text-sm text-text-primary" data-offline-pending-text="">
          {t('pending', { count: pending })}
        </p>
        {paused ? <p className="text-sm text-text-primary">{t('paused')}</p> : null}
        {pending > 0 ? (
          <Button
            type="button"
            size="lg"
            variant="secondary"
            className="self-start"
            onClick={() => void offlineSync.replay({ reset: true }).catch(() => undefined)}
          >
            {t('syncNow')}
          </Button>
        ) : null}
        {conflicts.length > 0 ? (
          <section
            className="flex flex-col gap-2 border-t border-border pt-3"
            data-offline-conflicts-list=""
          >
            <h3 className="text-sm font-medium text-text-primary">{t('conflictTitle')}</h3>
            <p className="text-sm text-text-secondary">{t('conflictHint')}</p>
            <ul className="flex flex-col gap-3">
              {conflicts.map((op) =>
                op.type === 'task.setStatus' && op.conflict ? (
                  <li key={op.id} className="flex flex-col gap-2" data-offline-conflict-item="">
                    <span className="text-sm text-text-primary">
                      {t('conflictItem', {
                        title: op.conflict.title,
                        mine: statusName(op.payload.status),
                        theirs: statusName(op.conflict.status),
                      })}
                    </span>
                    <span className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="lg"
                        variant="outline"
                        onClick={() =>
                          void offlineSync
                            .resolve(op.id, 'keep')
                            .then(() => toast({ title: t('kept'), variant: 'success' }))
                            .catch(() => undefined)
                        }
                        data-offline-keep-server=""
                      >
                        {t('keepServer')}
                      </Button>
                      <Button
                        type="button"
                        size="lg"
                        variant="secondary"
                        onClick={() =>
                          void offlineSync.resolve(op.id, 'apply').catch(() => undefined)
                        }
                        data-offline-apply-mine=""
                      >
                        {t('applyMine')}
                      </Button>
                    </span>
                  </li>
                ) : null,
              )}
            </ul>
          </section>
        ) : null}
        {failed.length > 0 ? (
          <section className="flex flex-col gap-2 border-t border-border pt-3">
            <h3 className="text-sm font-medium text-text-primary">{t('failedTitle')}</h3>
            <p className="text-sm text-text-secondary">{t('failedHint')}</p>
            <ul className="flex flex-col gap-3" data-offline-failed-list="">
              {failed.map((op) => (
                <li key={op.id} className="flex flex-col gap-2" data-offline-failed-item={op.type}>
                  <span className="text-sm text-text-primary">
                    <OpLabel op={op} />
                  </span>
                  <span className="text-xs text-text-secondary">
                    {errorMessage(new ApiError((op.lastError ?? 'UNKNOWN') as ErrorCode, ''))}
                  </span>
                  <span className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="lg"
                      variant="outline"
                      onClick={() => void offlineSync.retry(op.id).catch(() => undefined)}
                      data-offline-retry=""
                    >
                      {t('retry')}
                    </Button>
                    <Button
                      type="button"
                      size="lg"
                      variant="ghost"
                      onClick={() =>
                        void offlineSync
                          .discard(op.id)
                          .then(() => toast({ title: t('discarded'), variant: 'success' }))
                          .catch(() => undefined)
                      }
                      data-offline-discard=""
                    >
                      {t('discard')}
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
