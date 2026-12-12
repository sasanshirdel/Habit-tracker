'use client';

import { Alert, Button, Label, NativeSelect, Skeleton } from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type {
  DashboardHealth,
  DashboardOverview,
  DashboardPeriod,
  RateMetric,
  UnavailableMetric,
} from '@/lib/api/types';
import {
  PERIOD_CHOICES,
  formatCount,
  formatMicros,
  formatMinor,
  formatRate,
  periodQuery,
  type PeriodChoice,
} from '@/lib/dashboard/money';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';

/**
 * Owner dashboard (P10-06 part 2) on `GET /admin/dashboard/{overview,period,health}`
 * (`dashboard.read`, ADR-0090). Every number comes from the server as an aggregate; the console
 * only formats it — money from integer minor units per currency (never summed across currencies),
 * rates with their counts, and an explicit "not available" where the server says so. Each
 * section loads, fails and retries on its own.
 */

/** Labels of the metrics the server reports as having no source data. */
const MISSING_LABELS = {
  acquisitionChannels: 'missing.acquisitionChannels',
  onboardingCompletion: 'missing.onboardingCompletion',
} as const;

type Load<T> =
  | { readonly state: 'loading' }
  | { readonly state: 'error'; readonly error: unknown }
  | { readonly state: 'ready'; readonly data: T };

function useLoad<T>(path: string, query?: Record<string, string>) {
  const [load, setLoad] = useState<Load<T>>({ state: 'loading' });
  const key = query ? JSON.stringify(query) : '';
  const run = useCallback(async () => {
    setLoad({ state: 'loading' });
    try {
      const parsed = key ? (JSON.parse(key) as Record<string, string>) : undefined;
      setLoad({ state: 'ready', data: await adminApi.get<T>(path, parsed) });
    } catch (error) {
      setLoad({ state: 'error', error });
    }
  }, [path, key]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void run();
  }, [run]);
  return { load, retry: run };
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Tile({ label, value, detail }: { label: string; value: ReactNode; detail?: ReactNode }) {
  return (
    <div className="rounded-md border border-border bg-surface p-4">
      <dt className="text-sm text-text-secondary">{label}</dt>
      <dd className="mt-1 text-xl font-semibold tabular-nums">{value}</dd>
      {detail ? <dd className="mt-1 text-xs text-text-secondary">{detail}</dd> : null}
    </div>
  );
}

function Tiles({ children }: { children: ReactNode }) {
  return <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{children}</dl>;
}

function Loading() {
  const t = useTranslations('dashboard');
  return (
    <div className="grid gap-3 sm:grid-cols-3" role="status" aria-label={t('loading')}>
      <Skeleton className="h-20" />
      <Skeleton className="h-20" />
      <Skeleton className="h-20" />
    </div>
  );
}

function Failed({ error, retry }: { error: unknown; retry: () => void }) {
  const t = useTranslations('dashboard');
  return (
    <div className="space-y-2">
      <ErrorAlert error={error} />
      <Button variant="secondary" size="sm" onClick={retry}>
        {t('retry')}
      </Button>
    </div>
  );
}

function useReason() {
  const t = useTranslations('dashboard');
  return (metric: UnavailableMetric) =>
    metric.reason === 'no_source' ? t('reasonNoSource') : t('reasonNoDenominator');
}

/** A rate tile: the percentage with its counts, or "not available" with the server's reason. */
function RateTile({
  label,
  metric,
  detail,
}: {
  label: string;
  metric: RateMetric;
  detail?: string;
}) {
  const t = useTranslations('dashboard');
  const locale = useLocale();
  const reason = useReason();
  if (metric.status !== 'ok') {
    return <Tile label={label} value={t('unavailable')} detail={reason(metric)} />;
  }
  return (
    <Tile
      label={label}
      value={formatRate(metric.rate, locale)}
      detail={
        detail ??
        t('ratio', {
          numerator: formatCount(metric.numerator, locale),
          denominator: formatCount(metric.denominator, locale),
        })
      }
    />
  );
}

function UsersAndRevenue({ data }: { data: DashboardOverview }) {
  const t = useTranslations('dashboard');
  const locale = useLocale();
  const n = (v: number | string) => formatCount(v, locale);
  const by = data.subscriptions.byStatus;
  return (
    <>
      <Section id="dash-users" title={t('users.title')}>
        <Tiles>
          <Tile label={t('users.total')} value={n(data.users.total)} />
          <Tile label={t('users.dau')} value={n(data.users.active.dau)} />
          <Tile label={t('users.wau')} value={n(data.users.active.wau)} />
          <Tile label={t('users.mau')} value={n(data.users.active.mau)} />
          <Tile label={t('users.pendingDeletion')} value={n(data.users.pendingDeletion)} />
        </Tiles>
        <p className="text-xs text-text-secondary">{t('users.activeNote')}</p>
      </Section>
      <Section id="dash-revenue" title={t('subscriptions.title')}>
        <Tiles>
          <Tile label={t('subscriptions.paying')} value={n(data.subscriptions.paying)} />
          <Tile label={t('subscriptions.trial')} value={n(by.trial ?? 0)} />
          <Tile
            label={t('subscriptions.pastDue')}
            value={n((by.past_due ?? 0) + (by.grace ?? 0))}
          />
          <Tile label={t('subscriptions.unpaid')} value={n(data.subscriptions.unpaid)} />
          <Tile label={t('subscriptions.suspended')} value={n(by.suspended ?? 0)} />
        </Tiles>
        {data.revenue.byCurrency.length === 0 ? (
          <p className="text-sm text-text-secondary">{t('subscriptions.noRevenue')}</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {data.revenue.byCurrency.map((c) => (
              <div
                key={c.currency}
                className="rounded-md border border-border bg-surface p-4"
                data-testid={`revenue-${c.currency}`}
              >
                <h3 className="font-medium">
                  {t('subscriptions.currency', { currency: c.currency })}
                </h3>
                <dl className="mt-2 grid grid-cols-2 gap-2 text-sm">
                  <dt className="text-text-secondary">{t('subscriptions.mrr')}</dt>
                  <dd className="font-semibold tabular-nums">
                    {formatMinor(c.mrrMinor, c.currency, locale)}
                  </dd>
                  <dt className="text-text-secondary">{t('subscriptions.arr')}</dt>
                  <dd className="font-semibold tabular-nums">
                    {formatMinor(c.arrMinor, c.currency, locale)}
                  </dd>
                  <dt className="text-text-secondary">{t('subscriptions.recurring')}</dt>
                  <dd className="tabular-nums">{n(c.recurringSubscribers)}</dd>
                  <dt className="text-text-secondary">{t('subscriptions.lifetime')}</dt>
                  <dd className="tabular-nums">{n(c.lifetimeCustomers)}</dd>
                </dl>
                {c.unknownIntervalSubscribers > 0 ? (
                  <p className="mt-2 text-xs text-text-secondary">
                    {t('subscriptions.unknownInterval', { count: c.unknownIntervalSubscribers })}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        )}
        <p className="text-xs text-text-secondary">{t('subscriptions.currencyNote')}</p>
      </Section>
    </>
  );
}

function PeriodSections({ data }: { data: DashboardPeriod }) {
  const t = useTranslations('dashboard');
  const locale = useLocale();
  const n = (v: number | string) => formatCount(v, locale);
  const money = (list: readonly { currency: string; amountMinor: string }[]) =>
    list.length === 0
      ? t('period.none')
      : list.map((m) => formatMinor(m.amountMinor, m.currency, locale)).join(' · ');
  const { churn, conversion, payments, ai } = data;
  return (
    <>
      <Tiles>
        <Tile label={t('period.registrations')} value={n(data.registrations.total)} />
        <RateTile
          label={t('period.churn')}
          metric={churn}
          detail={
            churn.status === 'ok'
              ? t('period.churnDetail', {
                  churned: n(churn.numerator),
                  start: n(churn.subscribersAtStart),
                })
              : undefined
          }
        />
        <RateTile
          label={t('period.conversion')}
          metric={conversion}
          detail={
            conversion.status === 'ok'
              ? t('period.conversionDetail', {
                  converted: n(conversion.numerator),
                  registered: n(conversion.denominator),
                })
              : undefined
          }
        />
        <Tile label={t('period.newPaying')} value={n(conversion.newPayingCustomers)} />
        <RateTile label={t('period.paymentSuccess')} metric={payments.successRate} />
        <Tile label={t('period.pendingPayments')} value={n(payments.pending)} />
        <Tile label={t('period.paid')} value={money(payments.paidMinor)} />
        <Tile label={t('period.refunded')} value={money(payments.refundedMinor)} />
      </Tiles>
      {payments.byProvider.length > 0 ? (
        <table className="w-full text-sm">
          <caption className="text-start font-medium">{t('period.byProvider')}</caption>
          <thead>
            <tr className="text-text-secondary">
              <th scope="col" className="py-1 text-start font-normal">
                {t('period.provider')}
              </th>
              <th scope="col" className="py-1 text-start font-normal">
                {t('period.paymentSuccess')}
              </th>
              <th scope="col" className="py-1 text-start font-normal">
                {t('period.pendingPayments')}
              </th>
            </tr>
          </thead>
          <tbody>
            {payments.byProvider.map((p) => (
              <tr key={p.provider} className="border-t border-border">
                <td className="py-1" dir="ltr">
                  {p.provider}
                </td>
                <td className="py-1 tabular-nums">
                  {p.successRate.status === 'ok'
                    ? `${formatRate(p.successRate.rate, locale)} (${t('ratio', {
                        numerator: n(p.successRate.numerator),
                        denominator: n(p.successRate.denominator),
                      })})`
                    : t('unavailable')}
                </td>
                <td className="py-1 tabular-nums">{n(p.pending)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <details>
        <summary className="cursor-pointer text-sm">{t('period.dailyTable')}</summary>
        <table className="mt-2 text-sm">
          <thead>
            <tr className="text-text-secondary">
              <th scope="col" className="pe-6 text-start font-normal">
                {t('period.day')}
              </th>
              <th scope="col" className="text-start font-normal">
                {t('period.count')}
              </th>
            </tr>
          </thead>
          <tbody>
            {data.registrations.daily.map((d) => (
              <tr key={d.day}>
                <td className="pe-6 tabular-nums" dir="ltr">
                  {d.day}
                </td>
                <td className="tabular-nums">{n(d.count)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>

      <Section id="dash-ai" title={t('ai.title')}>
        {ai.requests === 0 ? (
          <p className="text-sm text-text-secondary">{t('ai.noUsage')}</p>
        ) : (
          <>
            <Tiles>
              <Tile label={t('ai.requests')} value={n(ai.requests)} />
              <Tile label={t('ai.succeeded')} value={n(ai.succeeded)} />
              <Tile label={t('ai.failed')} value={n(ai.failed)} />
              <Tile label={t('ai.blocked')} value={n(ai.blocked)} />
              <Tile label={t('ai.users')} value={n(ai.users)} />
              <Tile
                label={t('ai.tokens')}
                value={t('ai.tokensValue', {
                  input: n(ai.inputTokens),
                  output: n(ai.outputTokens),
                })}
              />
              <Tile
                label={t('ai.cost')}
                value={
                  ai.costMicros.length === 0
                    ? t('period.none')
                    : ai.costMicros
                        .map((c) => formatMicros(c.amountMicros, c.currency, locale))
                        .join(' · ')
                }
              />
              <RateTile label={t('ai.errorRate')} metric={ai.errorRate} />
            </Tiles>
            <p className="text-xs text-text-secondary" dir="auto">
              {t('ai.providers', { providers: ai.providers.join(', ') })}
            </p>
            {ai.providers.includes('fake') ? <Alert tone="info">{t('ai.fakeNote')}</Alert> : null}
          </>
        )}
      </Section>
    </>
  );
}

function Health({ data }: { data: DashboardHealth }) {
  const t = useTranslations('dashboard');
  const locale = useLocale();
  const status = (s: 'up' | 'down') => (s === 'up' ? t('health.up') : t('health.down'));
  const count = (v: number | null) => (v === null ? t('health.unknown') : formatCount(v, locale));
  return (
    <Tiles>
      <Tile label={t('health.database')} value={status(data.database)} />
      <Tile label={t('health.redis')} value={status(data.redis)} />
      <Tile label={t('health.webhookBacklog')} value={count(data.webhookBacklog)} />
      <Tile label={t('health.webhookDead')} value={count(data.webhookDeadLast7Days)} />
      <Tile label={t('health.pendingPayments')} value={count(data.paymentsPendingOverOneHour)} />
    </Tiles>
  );
}

export function Dashboard() {
  const t = useTranslations('dashboard');
  const locale = useLocale();
  const dateTime = useDateTime();
  const reason = useReason();
  const [days, setDays] = useState<PeriodChoice>(30);
  const [query, setQuery] = useState(() => periodQuery(30, new Date()));
  const overview = useLoad<DashboardOverview>('/admin/dashboard/overview');
  const period = useLoad<DashboardPeriod>('/admin/dashboard/period', query);
  const health = useLoad<DashboardHealth>('/admin/dashboard/health');

  function choose(value: string) {
    const next = Number(value) as PeriodChoice;
    setDays(next);
    setQuery(periodQuery(next, new Date()));
  }

  return (
    <div className="space-y-8">
      <p className="text-sm text-text-secondary">{t('aggregatesNote')}</p>

      {overview.load.state === 'loading' ? <Loading /> : null}
      {overview.load.state === 'error' ? (
        <Failed error={overview.load.error} retry={() => void overview.retry()} />
      ) : null}
      {overview.load.state === 'ready' ? (
        <>
          <p className="text-xs text-text-secondary">
            {t('asOf', { time: dateTime(overview.load.data.generatedAt) })}
          </p>
          <UsersAndRevenue data={overview.load.data} />
        </>
      ) : null}

      <Section id="dash-period" title={t('period.title')}>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="dash-period-select">{t('period.label')}</Label>
            <NativeSelect
              id="dash-period-select"
              value={String(days)}
              onChange={(event) => choose(event.target.value)}
            >
              {PERIOD_CHOICES.map((d) => (
                <option key={d} value={d}>
                  {t('period.days', { days: d })}
                </option>
              ))}
            </NativeSelect>
          </div>
          {period.load.state === 'ready' ? (
            <p className="pb-2 text-sm text-text-secondary">
              {t('period.range', {
                from: formatDay(period.load.data.period.from, locale),
                to: formatDay(period.load.data.period.to, locale),
              })}
            </p>
          ) : null}
        </div>
        {period.load.state === 'loading' ? <Loading /> : null}
        {period.load.state === 'error' ? (
          <Failed error={period.load.error} retry={() => void period.retry()} />
        ) : null}
        {period.load.state === 'ready' ? <PeriodSections data={period.load.data} /> : null}
      </Section>

      <Section id="dash-health" title={t('health.title')}>
        {health.load.state === 'loading' ? <Loading /> : null}
        {health.load.state === 'error' ? (
          <Failed error={health.load.error} retry={() => void health.retry()} />
        ) : null}
        {health.load.state === 'ready' ? <Health data={health.load.data} /> : null}
      </Section>

      {overview.load.state === 'ready' ? (
        <Section id="dash-missing" title={t('missing.title')}>
          <ul className="list-disc space-y-1 ps-5 text-sm">
            {Object.entries(overview.load.data.unavailable).map(([key, metric]) => (
              <li key={key}>
                {key in MISSING_LABELS
                  ? t(MISSING_LABELS[key as keyof typeof MISSING_LABELS])
                  : key}{' '}
                — <span className="text-text-secondary">{reason(metric)}</span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  );
}

/** A UTC day `YYYY-MM-DD` in the locale's calendar and digits (UTC, no time). */
function formatDay(day: string, locale: string): string {
  return new Intl.DateTimeFormat(locale === 'fa' ? 'fa-IR' : 'en-US', {
    dateStyle: 'medium',
    timeZone: 'UTC',
  }).format(new Date(`${day}T00:00:00Z`));
}
