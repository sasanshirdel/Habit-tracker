'use client';

import { Alert, Button, EmptyState, Label, NativeSelect, Skeleton } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type { FailedJob, JobRetryResult, SystemErrors, SystemQueues } from '@/lib/api/types';
import { hasPermission } from '@/lib/navigation/nav';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { useSession } from './session-provider';
import { StepUpCancelled, useStepUp } from './step-up-provider';

const COUNT_KEYS = ['waiting', 'active', 'delayed', 'failed', 'completed'] as const;
export const ERROR_WINDOWS = ['1', '24', '168', '720'] as const;
type ErrorWindow = (typeof ERROR_WINDOWS)[number];

/**
 * Background jobs (P10-12 part 2, ADR-0093): per-queue counts and the latest failed jobs of a
 * queue, each with its name, attempts, failure time, a redacted reason and its payload field names
 * only. "Retry" (`system.jobs.write`) goes through the step-up prompt; the API makes it idempotent
 * and audits it. Reading needs `system.read`. The API enforces all of this; the button only follows
 * the permission.
 */
export function SystemJobs() {
  const t = useTranslations('systemJobs');
  const { session } = useSession();
  const withStepUp = useStepUp();
  const dateTime = useDateTime();
  const canRetry = hasPermission(session?.permissions ?? [], 'system.jobs.write');

  const [queues, setQueues] = useState<SystemQueues | null>(null);
  const [queue, setQueue] = useState('');
  const queueRef = useRef('');
  const [failed, setFailed] = useState<readonly FailedJob[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadFailed = useCallback(async (name: string) => {
    if (!name) return;
    try {
      const page = await adminApi.get<{ items: FailedJob[] }>(
        `/admin/system/jobs/${encodeURIComponent(name)}/failed?limit=20`,
      );
      setFailed(page.items);
    } catch (caught) {
      setError(caught);
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const state = await adminApi.get<SystemQueues>('/admin/system/jobs');
      setQueues(state);
      setError(null);
      const name = queueRef.current || (state.items[0]?.name ?? '');
      queueRef.current = name;
      setQueue(name);
      await loadFailed(name);
    } catch (caught) {
      setError(caught);
    }
  }, [loadFailed]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load();
  }, [load]);

  async function retry(job: FailedJob) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await withStepUp(() =>
        adminApi.post<JobRetryResult>(
          `/admin/system/jobs/${encodeURIComponent(queue)}/failed/${encodeURIComponent(job.id)}/retry`,
          {},
        ),
      );
      setNotice(
        result.retried
          ? t('retried', { id: result.id })
          : t('alreadyRetried', { id: result.id, state: result.state }),
      );
      await load();
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4" aria-labelledby="jobs-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 id="jobs-heading" className="text-lg font-semibold">
            {t('title')}
          </h2>
          <p className="text-sm text-text-secondary">{t('description')}</p>
        </div>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void load()}>
          {t('refresh')}
        </Button>
      </div>
      <ErrorAlert error={error} />
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {queues === null ? (
        error ? null : (
          <Skeleton className="h-32 w-full" />
        )
      ) : (
        <>
          <ul className="grid gap-3 md:grid-cols-2">
            {queues.items.map((q) => (
              <li key={q.name} className="space-y-2 rounded-md border border-border p-3">
                <p className="font-medium">
                  {t('queue', { name: q.name })}
                  {q.paused ? (
                    <span className="ms-2 text-sm text-danger">{t('paused')}</span>
                  ) : null}
                </p>
                <dl className="grid grid-cols-3 gap-2 text-sm sm:grid-cols-5">
                  {COUNT_KEYS.map((key) => (
                    <div key={key}>
                      <dt className="text-xs text-text-secondary">{t(`counts.${key}`)}</dt>
                      <dd className="font-semibold tabular-nums">{q.counts[key]}</dd>
                    </div>
                  ))}
                </dl>
              </li>
            ))}
          </ul>
          <p className="text-xs text-text-secondary">
            {t('retention', {
              days: queues.retention.failedDays,
              hours: queues.retention.completedHours,
            })}
          </p>

          <div className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <h3 className="font-semibold">{t('failedTitle')}</h3>
              <div className="space-y-1.5">
                <Label htmlFor="jobs-queue">{t('queueSelect')}</Label>
                <NativeSelect
                  id="jobs-queue"
                  value={queue}
                  onChange={(event) => {
                    queueRef.current = event.target.value;
                    setQueue(event.target.value);
                    setFailed(null);
                    void loadFailed(event.target.value);
                  }}
                >
                  {queues.items.map((q) => (
                    <option key={q.name} value={q.name}>
                      {q.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>
            {failed === null ? (
              <Skeleton className="h-20 w-full" />
            ) : failed.length === 0 ? (
              <EmptyState
                headingLevel={4}
                title={t('noFailed')}
                description={t('noFailedDescription')}
              />
            ) : (
              <ul className="divide-y divide-border rounded-md border border-border">
                {failed.map((job) => (
                  <li key={job.id} className="flex flex-wrap items-start justify-between gap-3 p-3">
                    <div className="min-w-0 space-y-1">
                      <p className="font-medium">
                        <span dir="ltr">{job.name ?? t('unnamed')}</span>{' '}
                        <span className="text-xs text-text-secondary" dir="ltr">
                          #{job.id}
                        </span>
                      </p>
                      <p className="text-xs text-text-secondary">
                        {t('attempts', { made: job.attemptsMade, max: job.maxAttempts })} ·{' '}
                        {t('failedAt', { at: dateTime(job.failedAt) })}
                      </p>
                      <p className="text-sm break-words" dir="ltr">
                        {job.reason ?? t('noReason')}
                      </p>
                      <p className="text-xs text-text-secondary">
                        {job.payloadKeys.length > 0 ? (
                          <span>
                            {t('fields')} <span dir="ltr">{job.payloadKeys.join(', ')}</span>
                          </span>
                        ) : (
                          t('noFields')
                        )}
                      </p>
                    </div>
                    {canRetry ? (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        aria-label={`${t('retry')} #${job.id}`}
                        onClick={() => void retry(job)}
                      >
                        {t('retry')}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * Server errors (P10-12 part 2, ADR-0093): unexpected 5xx of the API grouped by route template and
 * error type over a chosen period, and the latest ones with their request ids (to find the full log
 * line). Identifiers only — the API stores no message, request content or personal data. Needs
 * `system.read`.
 */
export function SystemErrorsView() {
  const t = useTranslations('systemErrors');
  const dateTime = useDateTime();
  const [hours, setHours] = useState<ErrorWindow>('24');
  const [data, setData] = useState<SystemErrors | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async (window: ErrorWindow) => {
    try {
      setData(await adminApi.get<SystemErrors>(`/admin/system/errors?hours=${window}&limit=20`));
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load(hours);
  }, [load, hours]);

  const route = (value: string | null) => value ?? t('unknownRoute');

  return (
    <section className="space-y-4" aria-labelledby="errors-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h2 id="errors-heading" className="text-lg font-semibold">
            {t('title')}
          </h2>
          <p className="text-sm text-text-secondary">
            {t('description', { days: data?.retentionDays ?? 30 })}
          </p>
        </div>
        <div className="flex items-end gap-2">
          <div className="space-y-1.5">
            <Label htmlFor="errors-window">{t('window')}</Label>
            <NativeSelect
              id="errors-window"
              value={hours}
              onChange={(event) => setHours(event.target.value as ErrorWindow)}
            >
              {ERROR_WINDOWS.map((w) => (
                <option key={w} value={w}>
                  {t(`windows.${w}`)}
                </option>
              ))}
            </NativeSelect>
          </div>
          <Button type="button" variant="outline" onClick={() => void load(hours)}>
            {t('refresh')}
          </Button>
        </div>
      </div>
      <ErrorAlert error={error} />
      {data === null ? (
        error ? null : (
          <Skeleton className="h-32 w-full" />
        )
      ) : data.total === 0 ? (
        <EmptyState headingLevel={3} title={t('none')} description={t('noneDescription')} />
      ) : (
        <>
          <p className="text-sm font-medium">{t('total', { count: data.total })}</p>
          <div className="space-y-2">
            <h3 className="font-semibold">{t('groupsTitle')}</h3>
            <ul className="divide-y divide-border rounded-md border border-border">
              {data.groups.map((g) => (
                <li
                  key={`${g.method} ${g.route ?? ''} ${g.status} ${g.code} ${g.errorClass ?? ''} ${g.errorCode ?? ''}`}
                  className="flex flex-wrap items-start justify-between gap-3 p-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium break-all" dir="ltr">
                      {g.method} {route(g.route)}
                    </p>
                    <p className="text-xs text-text-secondary" dir="ltr">
                      {[String(g.status), g.code, g.errorClass, g.errorCode]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                  <div className="text-end text-sm">
                    <p className="font-semibold">{t('count', { count: g.count })}</p>
                    <p className="text-xs text-text-secondary">
                      {t('lastSeen', { at: dateTime(g.lastSeenAt) })}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
          <div className="space-y-2">
            <h3 className="font-semibold">{t('recentTitle')}</h3>
            <ul className="divide-y divide-border rounded-md border border-border">
              {data.recent.map((e) => (
                <li key={e.id} className="space-y-0.5 p-3 text-sm">
                  <p className="break-all" dir="ltr">
                    {e.method} {route(e.route)} · {e.status} · {e.code}
                    {e.errorClass ? ` · ${e.errorClass}` : ''}
                  </p>
                  <p className="text-xs text-text-secondary">
                    {dateTime(e.occurredAt)} ·{' '}
                    <span dir="ltr">{t('requestId', { id: e.requestId })}</span>
                  </p>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </section>
  );
}
