'use client';

import { Alert, Button, EmptyState, Label, NativeSelect, Skeleton } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import {
  SECURITY_EVENT_TYPES,
  type AuditChainStatus,
  type SecurityEventItem,
  type SecurityEvents,
  type SecurityOverview as Overview,
} from '@/lib/api/types';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';

export const SECURITY_WINDOWS = ['1', '24', '168', '720', '2160'] as const;
type SecurityWindow = (typeof SECURITY_WINDOWS)[number];
const SOURCES = ['all', 'admin', 'customer'] as const;
type Source = (typeof SOURCES)[number];

/**
 * Security monitoring overview (P10-13 part 1, ADR-0099; `security.read`): threshold flags of the
 * last 15 minutes (shown here only — there is no external alerting yet) and counts per event type
 * over 15 minutes, 24 hours and 7 days. Every load is audited by the API.
 */
export function SecurityOverview() {
  const t = useTranslations('monitoring');
  const dateTime = useDateTime();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      setData(await adminApi.get<Overview>('/admin/security/overview'));
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load();
  }, [load]);

  return (
    <section className="space-y-4" aria-labelledby="monitoring-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 id="monitoring-heading" className="text-2xl font-semibold">
            {t('title')}
          </h1>
          <p className="text-sm text-text-secondary">
            {t('description', { days: data?.retentionDays ?? 90 })}
          </p>
        </div>
        <Button type="button" variant="outline" onClick={() => void load()}>
          {t('refresh')}
        </Button>
      </div>
      <ErrorAlert error={error} />
      {data === null ? (
        error ? null : (
          <Skeleton className="h-40 w-full" />
        )
      ) : (
        <>
          {data.flags.length === 0 ? (
            <Alert tone="success">{t('flags.none')}</Alert>
          ) : (
            <Alert tone="danger">
              <p className="font-semibold">{t('flags.title')}</p>
              <ul className="list-disc ps-5">
                {data.flags.map((flag) => (
                  <li key={flag.type}>
                    {t('flags.item', {
                      type: t(`types.${flag.type}`),
                      count: flag.count,
                      threshold: flag.threshold,
                      minutes: flag.windowMinutes,
                    })}
                  </li>
                ))}
              </ul>
            </Alert>
          )}
          <p className="text-xs text-text-secondary">
            {t('generatedAt', { at: dateTime(data.generatedAt), seconds: data.signalDelaySeconds })}
          </p>
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full text-sm">
              <thead className="bg-surface-secondary text-text-secondary">
                <tr>
                  <th scope="col" className="p-2 text-start font-medium">
                    {t('counts.type')}
                  </th>
                  <th scope="col" className="p-2 text-end font-medium">
                    {t('counts.last15m')}
                  </th>
                  <th scope="col" className="p-2 text-end font-medium">
                    {t('counts.last24h')}
                  </th>
                  <th scope="col" className="p-2 text-end font-medium">
                    {t('counts.last7d')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {SECURITY_EVENT_TYPES.map((type) => (
                  <tr key={type}>
                    <th scope="row" className="p-2 text-start font-normal">
                      {t(`types.${type}`)}
                    </th>
                    <td className="p-2 text-end tabular-nums">{data.counts.last15m[type] ?? 0}</td>
                    <td className="p-2 text-end tabular-nums">{data.counts.last24h[type] ?? 0}</td>
                    <td className="p-2 text-end tabular-nums">{data.counts.last7d[type] ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

/**
 * Admin audit log hash-chain verification on demand (read-only; the API runs the database check
 * and audits the request). Shows the head record's sequence number and hash so the Owner can note
 * them outside the database.
 */
export function AuditChainCheck() {
  const t = useTranslations('monitoring.chain');
  const dateTime = useDateTime();
  const [status, setStatus] = useState<AuditChainStatus | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function verify() {
    setBusy(true);
    try {
      setStatus(await adminApi.get<AuditChainStatus>('/admin/security/audit-chain'));
      setError(null);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3" aria-labelledby="chain-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h2 id="chain-heading" className="text-lg font-semibold">
            {t('title')}
          </h2>
          <p className="text-sm text-text-secondary">{t('description')}</p>
        </div>
        <Button type="button" onClick={() => void verify()} disabled={busy}>
          {busy ? t('verifying') : t('verify')}
        </Button>
      </div>
      <ErrorAlert error={error} />
      {status === null ? null : (
        <div className="space-y-2">
          {status.intact ? (
            <Alert tone="success">{t('intact', { records: status.records })}</Alert>
          ) : (
            <Alert tone="danger">{t('broken', { seq: status.firstBrokenSeq ?? '—' })}</Alert>
          )}
          <dl className="grid gap-1 text-sm sm:grid-cols-[auto_1fr] sm:gap-x-4">
            <dt className="text-text-secondary">{t('verifiedAt')}</dt>
            <dd>{dateTime(status.verifiedAt)}</dd>
            <dt className="text-text-secondary">{t('headSeq')}</dt>
            <dd dir="ltr" className="text-start">
              {status.headSeq ?? '—'}
            </dd>
            <dt className="text-text-secondary">{t('headHash')}</dt>
            <dd dir="ltr" className="text-start font-mono text-xs break-all">
              {status.headHash ?? '—'}
            </dd>
          </dl>
        </div>
      )}
    </section>
  );
}

/**
 * Recent security events (identifiers only): admin events straight from the audit log (with their
 * audit sequence number) and aggregated customer signals, filtered by source, type and period.
 */
export function SecurityEventsList() {
  const t = useTranslations('monitoring.events');
  const tt = useTranslations('monitoring.types');
  const dateTime = useDateTime();
  const [hours, setHours] = useState<SecurityWindow>('24');
  const [source, setSource] = useState<Source>('all');
  const [type, setType] = useState<string>('all');
  const [data, setData] = useState<SecurityEvents | null>(null);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async (h: SecurityWindow, s: Source, ty: string) => {
    const params = new URLSearchParams({ hours: h, limit: '50' });
    if (s !== 'all') params.set('source', s);
    if (ty !== 'all') params.set('type', ty);
    try {
      setData(await adminApi.get<SecurityEvents>(`/admin/security/events?${params.toString()}`));
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load(hours, source, type);
  }, [load, hours, source, type]);

  const describe = (item: SecurityEventItem): string => {
    const parts: string[] = [];
    if (item.ipPrefix) parts.push(t('network', { prefix: item.ipPrefix }));
    if (item.source === 'admin') {
      parts.push(t('auditSeq', { seq: item.auditSeq }));
      if (item.reason) parts.push(t('reason', { reason: item.reason }));
      if (item.purpose) parts.push(t('purpose', { purpose: item.purpose }));
    } else if (item.detail) {
      parts.push(t('policy', { policy: item.detail }));
    }
    return parts.join(' · ');
  };

  return (
    <section className="space-y-4" aria-labelledby="events-heading">
      <div className="space-y-1">
        <h2 id="events-heading" className="text-lg font-semibold">
          {t('title')}
        </h2>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="events-source">{t('source')}</Label>
          <NativeSelect
            id="events-source"
            value={source}
            onChange={(event) => setSource(event.target.value as Source)}
          >
            {SOURCES.map((s) => (
              <option key={s} value={s}>
                {t(`sources.${s}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="events-type">{t('type')}</Label>
          <NativeSelect
            id="events-type"
            value={type}
            onChange={(event) => setType(event.target.value)}
          >
            <option value="all">{t('allTypes')}</option>
            {SECURITY_EVENT_TYPES.map((ty) => (
              <option key={ty} value={ty}>
                {tt(ty)}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="events-window">{t('window')}</Label>
          <NativeSelect
            id="events-window"
            value={hours}
            onChange={(event) => setHours(event.target.value as SecurityWindow)}
          >
            {SECURITY_WINDOWS.map((w) => (
              <option key={w} value={w}>
                {t(`windows.${w}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
        <Button type="button" variant="outline" onClick={() => void load(hours, source, type)}>
          {t('refresh')}
        </Button>
      </div>
      <ErrorAlert error={error} />
      {data === null ? (
        error ? null : (
          <Skeleton className="h-32 w-full" />
        )
      ) : data.items.length === 0 ? (
        <EmptyState headingLevel={3} title={t('none')} description={t('noneDescription')} />
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {data.items.map((item) => (
            <li
              key={`${item.source}-${item.id}`}
              className="flex flex-wrap items-start justify-between gap-3 p-3"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">{tt(item.type)}</p>
                <p className="text-xs break-all text-text-secondary">{describe(item)}</p>
              </div>
              <div className="text-end text-sm">
                <p className="font-semibold">{t('count', { count: item.count })}</p>
                <p className="text-xs text-text-secondary">{dateTime(item.occurredAt)}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
