'use client';

import { Alert, Button, EmptyState, Input, Label, NativeSelect, Skeleton } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type { AuditEvent, AuditPage } from '@/lib/api/types';
import {
  EMPTY_AUDIT_FILTERS,
  auditQuery,
  describeRecord,
  isValidActionFilter,
  type AuditFilters,
} from '@/lib/audit/query';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';

/**
 * Audit log viewer (P10-06 on `GET /admin/audit-events`, `audit.read`, ADR-0087): newest first,
 * filters by action, outcome and UTC days, "load more" with the API's keyset cursor. Read-only;
 * the API already redacted secrets and keeps only the client's network prefix.
 */
export function AuditLog() {
  const t = useTranslations('audit');
  const dateTime = useDateTime();
  const [draft, setDraft] = useState<AuditFilters>(EMPTY_AUDIT_FILTERS);
  const [filters, setFilters] = useState<AuditFilters>(EMPTY_AUDIT_FILTERS);
  const [events, setEvents] = useState<readonly AuditEvent[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (applied: AuditFilters, after: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const page = await adminApi.get<AuditPage>('/admin/audit-events', auditQuery(applied, after));
      setEvents((current) => (after && current ? [...current, ...page.data] : page.data));
      setCursor(page.page.hasMore ? page.page.nextCursor : null);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load(filters, null);
  }, [filters, load]);

  function onFilter(event: FormEvent) {
    event.preventDefault();
    if (!isValidActionFilter(draft.action)) return;
    setFilters({ ...draft });
  }

  const actionInvalid = !isValidActionFilter(draft.action);

  return (
    <section className="space-y-6">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <form onSubmit={onFilter} className="flex flex-wrap items-end gap-3" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="audit-action">{t('action')}</Label>
          <Input
            id="audit-action"
            dir="ltr"
            placeholder="admin.auth.login"
            aria-invalid={actionInvalid || undefined}
            value={draft.action}
            onChange={(event) => setDraft({ ...draft, action: event.target.value })}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="audit-outcome">{t('outcome')}</Label>
          <NativeSelect
            id="audit-outcome"
            value={draft.outcome}
            onChange={(event) =>
              setDraft({ ...draft, outcome: event.target.value as AuditFilters['outcome'] })
            }
          >
            <option value="">{t('any')}</option>
            <option value="success">{t('success')}</option>
            <option value="refused">{t('refused')}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="audit-from">{t('from')}</Label>
          <Input
            id="audit-from"
            type="date"
            value={draft.from}
            onChange={(event) => setDraft({ ...draft, from: event.target.value })}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="audit-to">{t('to')}</Label>
          <Input
            id="audit-to"
            type="date"
            value={draft.to}
            onChange={(event) => setDraft({ ...draft, to: event.target.value })}
          />
        </div>
        <Button type="submit" disabled={busy || actionInvalid}>
          {t('apply')}
        </Button>
      </form>
      {actionInvalid ? <Alert tone="danger">{t('actionInvalid')}</Alert> : null}
      <p className="text-xs text-text-secondary">{t('utc')}</p>
      <ErrorAlert error={error} />
      {events === null ? (
        error ? null : (
          <Skeleton className="h-24 w-full" />
        )
      ) : events.length === 0 ? (
        <EmptyState title={t('emptyTitle')} description={t('emptyDescription')} />
      ) : (
        <ol className="space-y-2" data-testid="audit-events">
          {events.map((event) => (
            <li key={event.id} className="rounded-md border border-border bg-surface p-3 text-sm">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-mono" dir="ltr">
                  {event.action}
                </span>
                <span
                  className={
                    event.outcome === 'success'
                      ? 'text-text-secondary'
                      : 'font-semibold text-danger'
                  }
                >
                  {event.outcome === 'success' ? t('success') : t('refused')}
                </span>
                <span className="text-text-secondary">{dateTime(event.occurredAt)}</span>
              </div>
              <dl className="mt-2 grid gap-x-4 gap-y-1 text-xs text-text-secondary sm:grid-cols-2">
                <div>
                  <dt className="inline font-medium">{t('actor')}: </dt>
                  <dd className="inline" dir="ltr">
                    {event.actor.label ?? event.actor.type}
                  </dd>
                </div>
                {event.target ? (
                  <div>
                    <dt className="inline font-medium">{t('target')}: </dt>
                    <dd className="inline font-mono" dir="ltr">
                      {event.target.type}:{event.target.id}
                    </dd>
                  </div>
                ) : null}
                {event.request.ipPrefix ? (
                  <div>
                    <dt className="inline font-medium">{t('network')}: </dt>
                    <dd className="inline font-mono" dir="ltr">
                      {event.request.ipPrefix}
                    </dd>
                  </div>
                ) : null}
                {Object.keys(event.details).length ? (
                  <div className="sm:col-span-2">
                    <dt className="inline font-medium">{t('details')}: </dt>
                    <dd className="inline font-mono break-all" dir="ltr">
                      {describeRecord(event.details)}
                    </dd>
                  </div>
                ) : null}
                {event.before || event.after ? (
                  <div className="sm:col-span-2">
                    <dt className="inline font-medium">{t('change')}: </dt>
                    <dd className="inline font-mono break-all" dir="ltr">
                      {describeRecord(event.before)} → {describeRecord(event.after)}
                    </dd>
                  </div>
                ) : null}
              </dl>
            </li>
          ))}
        </ol>
      )}
      {cursor ? (
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void load(filters, cursor)}
        >
          {t('more')}
        </Button>
      ) : null}
    </section>
  );
}
