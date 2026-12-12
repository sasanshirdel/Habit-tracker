'use client';

import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  NativeSelect,
  Skeleton,
} from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type {
  BillingAccount,
  BillingGateway,
  BillingPage,
  BillingPayment,
  BillingPlan,
  BillingSubscription,
} from '@/lib/api/types';
import { formatMinor } from '@/lib/dashboard/money';
import { hasPermission } from '@/lib/navigation/nav';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { useSession } from './session-provider';
import { StepUpCancelled, useStepUp } from './step-up-provider';

/** A fresh idempotency key for one grant / revoke attempt (a retried request reuses it). */
function newRequestKey(): string {
  return globalThis.crypto.randomUUID();
}

/** Whole days 1–366 from a text field, else `undefined`. */
export function grantDaysOf(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const days = Number(trimmed);
  return days >= 1 && days <= 366 ? days : undefined;
}

/** Whether `text` is a plausible reason: 3–200 characters after trimming. */
export function validReason(text: string): boolean {
  const length = Array.from(text.trim()).length;
  return length >= 3 && length <= 200;
}

/** `?userId=` for a UUID, else `?email=` (exact match only; the API does no fuzzy search). */
export function lookupQuery(text: string): { userId: string } | { email: string } | null {
  const value = text.trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    return { userId: value.toLowerCase() };
  }
  if (value.includes('@') && value.length >= 3 && value.length <= 254) return { email: value };
  return null;
}

function Code({ children }: { children: string }) {
  return (
    <span className="font-mono text-xs" dir="ltr">
      {children}
    </span>
  );
}

/**
 * Billing administration (P10-08 part 1, ADR-0092). Each part shows only with its read permission:
 * payment gateways (`payments.read`; on/off with `payments.providers.write` — Owner / Super Admin —
 * and a fresh step-up; only "configured: yes/no", never a credential), plans and prices
 * (`plans.read`, read-only: prices of a published version never change), one account's billing by
 * exact id or e-mail (`subscriptions.read`; grant / revoke a plan with `subscriptions.adjust`,
 * step-up and a reason), recent subscriptions and payments. The API enforces all of it.
 */
export function BillingAdmin() {
  const t = useTranslations('billing');
  const { session } = useSession();
  const permissions = session?.permissions ?? [];
  const can = (permission: string) => hasPermission(permissions, permission);

  return (
    <section className="space-y-10">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      {can('payments.read') ? (
        <GatewaysSection canSwitch={can('payments.providers.write')} />
      ) : null}
      {can('subscriptions.read') ? (
        <AccountSection canAdjust={can('subscriptions.adjust')} />
      ) : null}
      {can('plans.read') ? <PlansSection /> : null}
      {can('subscriptions.read') ? <SubscriptionsSection /> : null}
      {can('payments.read') ? <PaymentsSection /> : null}
    </section>
  );
}

function GatewaysSection({ canSwitch }: { canSwitch: boolean }) {
  const t = useTranslations('billing.gateways');
  const withStepUp = useStepUp();
  const dateTime = useDateTime();
  const [items, setItems] = useState<readonly BillingGateway[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    adminApi
      .get<{ items: BillingGateway[] }>('/admin/billing/gateways')
      .then((res) => live && setItems(res.items))
      .catch((caught: unknown) => live && setError(caught));
    return () => {
      live = false;
    };
  }, []);

  async function toggle(gateway: BillingGateway) {
    setBusy(true);
    setError(null);
    try {
      const updated = await withStepUp(() =>
        adminApi.put<BillingGateway>(`/admin/billing/gateways/${gateway.provider}`, {
          enabled: !gateway.enabled,
        }),
      );
      setItems((list) => list?.map((g) => (g.provider === updated.provider ? updated : g)) ?? list);
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3" aria-labelledby="gateways-heading">
      <h2 id="gateways-heading" className="text-lg font-semibold">
        {t('title')}
      </h2>
      <p className="text-sm text-text-secondary">{t('explain')}</p>
      <ErrorAlert error={error} />
      {items === null ? (
        error ? null : (
          <Skeleton className="h-24 w-full" />
        )
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {items.map((gateway) => (
            <li
              key={gateway.provider}
              className="flex flex-wrap items-center justify-between gap-3 p-3"
            >
              <div className="space-y-0.5">
                <p className="font-medium">
                  <Code>{gateway.provider}</Code>
                </p>
                <p className="text-xs text-text-secondary">
                  {gateway.configured
                    ? t('configured', {
                        mode: gateway.mode ?? '—',
                        currencies: gateway.currencies.join(', '),
                      })
                    : t('notConfigured')}
                </p>
                <p className="text-xs text-text-secondary">
                  {gateway.open ? t('open') : t('closed')}
                  {gateway.updatedAt
                    ? ` · ${t('changedAt', { at: dateTime(gateway.updatedAt) })}`
                    : ''}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={gateway.enabled}
                aria-label={gateway.provider}
                disabled={!canSwitch || busy}
                onClick={() => void toggle(gateway)}
                className="rounded-md border border-border px-3 py-1 text-sm font-medium aria-checked:border-accent aria-checked:text-accent disabled:opacity-60"
              >
                {gateway.enabled ? t('on') : t('off')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function PlansSection() {
  const t = useTranslations('billing.plans');
  const locale = useLocale();
  const [plans, setPlans] = useState<readonly BillingPlan[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    adminApi
      .get<{ items: BillingPlan[] }>('/admin/billing/plans')
      .then((res) => live && setPlans(res.items))
      .catch((caught: unknown) => live && setError(caught));
    return () => {
      live = false;
    };
  }, []);

  return (
    <section className="space-y-3" aria-labelledby="plans-heading">
      <h2 id="plans-heading" className="text-lg font-semibold">
        {t('title')}
      </h2>
      <Alert tone="info">{t('immutable')}</Alert>
      <ErrorAlert error={error} />
      {plans === null ? (
        error ? null : (
          <Skeleton className="h-24 w-full" />
        )
      ) : (
        <ul className="space-y-3" data-testid="billing-plans">
          {plans.map((plan) => (
            <li key={plan.key} className="rounded-md border border-border p-3 text-sm">
              <p className="font-medium">
                {locale === 'fa' ? plan.names.fa : plan.names.en} <Code>{plan.key}</Code>
              </p>
              <ul className="mt-2 space-y-2">
                {plan.versions.map((version) => (
                  <li key={version.id} className="space-y-1">
                    <p className="text-xs text-text-secondary">
                      {t('version', {
                        version: version.version,
                        status: version.status,
                        live: version.liveSubscriptions,
                      })}
                    </p>
                    {version.prices.length === 0 ? null : (
                      <ul className="flex flex-wrap gap-2">
                        {version.prices.map((price) => (
                          <li
                            key={`${price.currency}-${price.interval}`}
                            className="rounded border border-border px-2 py-0.5 text-xs"
                          >
                            {formatMinor(String(price.amountMinor), price.currency, locale)} /{' '}
                            {t(
                              `interval.${price.interval === 'year' ? 'year' : price.interval === 'lifetime' ? 'lifetime' : 'month'}`,
                            )}
                            {price.active && !price.placeholder ? '' : ` · ${t('notOnSale')}`}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SubscriptionRow({ row }: { row: BillingSubscription }) {
  const t = useTranslations('billing');
  const dateTime = useDateTime();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Code>{`${row.planKey} v${row.planVersion}`}</Code>
      <Code>{row.status}</Code>
      <span className="text-text-secondary">{t('source', { source: row.source })}</span>
      <span className="text-text-secondary">
        {t('period', { from: dateTime(row.startsAt), to: row.endsAt ? dateTime(row.endsAt) : '—' })}
      </span>
    </div>
  );
}

function PaymentRow({ row }: { row: BillingPayment }) {
  const locale = useLocale();
  const dateTime = useDateTime();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="font-medium">
        {formatMinor(String(row.amountMinor), row.currency, locale)}
      </span>
      <Code>{row.status}</Code>
      <Code>{row.provider}</Code>
      <span className="text-text-secondary">{dateTime(row.createdAt)}</span>
      {row.failureCode ? <Code>{row.failureCode}</Code> : null}
      <Code>{row.userId}</Code>
    </div>
  );
}

function AccountSection({ canAdjust }: { canAdjust: boolean }) {
  const t = useTranslations('billing.account');
  const withStepUp = useStepUp();
  const [query, setQuery] = useState('');
  const [invalidQuery, setInvalidQuery] = useState(false);
  const [account, setAccount] = useState<BillingAccount | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [grant, setGrant] = useState({ planKey: 'pro', days: '30', reason: '' });
  const [grantKey, setGrantKey] = useState(newRequestKey);
  const [revokeReason, setRevokeReason] = useState('');
  const [revokeKey, setRevokeKey] = useState(newRequestKey);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [invalid, setInvalid] = useState<'days' | 'reason' | null>(null);

  async function onLookup(event: FormEvent) {
    event.preventDefault();
    const params = lookupQuery(query);
    setInvalidQuery(params === null);
    if (params === null) return;
    setBusy(true);
    setError(null);
    try {
      setAccount(await adminApi.get<BillingAccount>('/admin/billing/users/lookup', params));
    } catch (caught) {
      setAccount(null);
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function onGrant(event: FormEvent) {
    event.preventDefault();
    if (!account) return;
    const days = grantDaysOf(grant.days);
    if (days === undefined) return setInvalid('days');
    if (!validReason(grant.reason)) return setInvalid('reason');
    setInvalid(null);
    setBusy(true);
    setError(null);
    try {
      const updated = await withStepUp(() =>
        adminApi.post<BillingAccount>(`/admin/billing/users/${account.userId}/plan/grant`, {
          planKey: grant.planKey,
          days,
          reason: grant.reason.trim(),
          requestKey: grantKey,
        }),
      );
      setAccount(updated);
      setGrant({ ...grant, reason: '' });
      setGrantKey(newRequestKey());
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function onRevoke() {
    if (!account) return;
    if (!validReason(revokeReason)) {
      setConfirmRevoke(false);
      return setInvalid('reason');
    }
    setInvalid(null);
    setBusy(true);
    setError(null);
    try {
      const updated = await withStepUp(() =>
        adminApi.post<BillingAccount>(`/admin/billing/users/${account.userId}/plan/revoke`, {
          reason: revokeReason.trim(),
          requestKey: revokeKey,
        }),
      );
      setAccount(updated);
      setRevokeReason('');
      setRevokeKey(newRequestKey());
      setConfirmRevoke(false);
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
      setConfirmRevoke(false);
    } finally {
      setBusy(false);
    }
  }

  const revocable = account?.current?.source === 'admin' && !account.providerSubscriptionLive;

  return (
    <section className="space-y-3" aria-labelledby="account-heading">
      <h2 id="account-heading" className="text-lg font-semibold">
        {t('title')}
      </h2>
      <p className="text-sm text-text-secondary">{t('explain')}</p>
      <form onSubmit={onLookup} className="flex flex-wrap items-end gap-3" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="billing-lookup">{t('lookupLabel')}</Label>
          <Input
            id="billing-lookup"
            dir="ltr"
            value={query}
            aria-invalid={invalidQuery || undefined}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <Button type="submit" disabled={busy}>
          {t('lookup')}
        </Button>
      </form>
      {invalidQuery ? <Alert tone="danger">{t('lookupInvalid')}</Alert> : null}
      <ErrorAlert error={error} />
      {account ? (
        <div
          className="space-y-4 rounded-md border border-border p-3 text-sm"
          data-testid="billing-account"
        >
          <p>
            {t('account')} <Code>{account.userId}</Code>
          </p>
          <div className="space-y-1">
            <h3 className="font-medium">{t('current')}</h3>
            {account.current ? <SubscriptionRow row={account.current} /> : <p>{t('freePlan')}</p>}
            {account.providerSubscriptionLive ? (
              <p className="text-xs text-text-secondary">{t('providerLive')}</p>
            ) : null}
          </div>

          {canAdjust ? (
            account.current === null ? (
              <form onSubmit={onGrant} className="space-y-3" noValidate>
                <h3 className="font-medium">{t('grantTitle')}</h3>
                <div className="grid gap-3 md:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="grant-plan">{t('plan')}</Label>
                    <NativeSelect
                      id="grant-plan"
                      value={grant.planKey}
                      onChange={(event) => setGrant({ ...grant, planKey: event.target.value })}
                    >
                      <option value="pro">pro</option>
                    </NativeSelect>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="grant-days">{t('days')}</Label>
                    <Input
                      id="grant-days"
                      inputMode="numeric"
                      dir="ltr"
                      value={grant.days}
                      aria-invalid={invalid === 'days' || undefined}
                      onChange={(event) => setGrant({ ...grant, days: event.target.value })}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="grant-reason">{t('reason')}</Label>
                    <Input
                      id="grant-reason"
                      maxLength={200}
                      value={grant.reason}
                      aria-invalid={invalid === 'reason' || undefined}
                      onChange={(event) => setGrant({ ...grant, reason: event.target.value })}
                    />
                  </div>
                </div>
                {invalid === 'days' ? <Alert tone="danger">{t('daysInvalid')}</Alert> : null}
                {invalid === 'reason' ? <Alert tone="danger">{t('reasonInvalid')}</Alert> : null}
                <p className="text-xs text-text-secondary">{t('grantExplain')}</p>
                <Button type="submit" disabled={busy}>
                  {t('grant')}
                </Button>
              </form>
            ) : revocable ? (
              <div className="space-y-3">
                <h3 className="font-medium">{t('revokeTitle')}</h3>
                <div className="space-y-1.5">
                  <Label htmlFor="revoke-reason">{t('reason')}</Label>
                  <Input
                    id="revoke-reason"
                    maxLength={200}
                    value={revokeReason}
                    aria-invalid={invalid === 'reason' || undefined}
                    onChange={(event) => setRevokeReason(event.target.value)}
                  />
                </div>
                {invalid === 'reason' ? <Alert tone="danger">{t('reasonInvalid')}</Alert> : null}
                <Button
                  type="button"
                  variant="danger"
                  disabled={busy}
                  onClick={() => setConfirmRevoke(true)}
                >
                  {t('revoke')}
                </Button>
              </div>
            ) : (
              <p className="text-xs text-text-secondary">{t('notRevocable')}</p>
            )
          ) : null}

          <div className="space-y-1">
            <h3 className="font-medium">{t('history')}</h3>
            {account.subscriptions.length === 0 ? (
              <p className="text-text-secondary">{t('none')}</p>
            ) : (
              <ul className="space-y-1">
                {account.subscriptions.map((row) => (
                  <li key={row.id}>
                    <SubscriptionRow row={row} />
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="space-y-1">
            <h3 className="font-medium">{t('payments')}</h3>
            {account.payments.length === 0 ? (
              <p className="text-text-secondary">{t('none')}</p>
            ) : (
              <ul className="space-y-1">
                {account.payments.map((row) => (
                  <li key={row.id}>
                    <PaymentRow row={row} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}

      <Dialog open={confirmRevoke} onOpenChange={setConfirmRevoke}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('confirmTitle')}</DialogTitle>
            <DialogDescription>{t('confirmDescription')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirmRevoke(false)}>
              {t('cancel')}
            </Button>
            <Button type="button" variant="danger" disabled={busy} onClick={() => void onRevoke()}>
              {t('confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function usePagedList<T>(path: string, filter: Record<string, string>) {
  const [items, setItems] = useState<readonly T[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const key = JSON.stringify(filter);

  const load = useCallback(
    async (after: string | null) => {
      try {
        const query: Record<string, string> = JSON.parse(key) as Record<string, string>;
        const page = await adminApi.get<BillingPage<T>>(path, {
          ...query,
          ...(after ? { cursor: after } : {}),
        });
        setItems((list) => (after && list ? [...list, ...page.items] : page.items));
        setCursor(page.nextCursor);
        setError(null);
      } catch (caught) {
        setError(caught);
      }
    },
    [path, key],
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load(null);
  }, [load]);

  return { items, cursor, error, more: () => void load(cursor) };
}

function SubscriptionsSection() {
  const t = useTranslations('billing.subscriptions');
  const [status, setStatus] = useState('');
  const list = usePagedList<BillingSubscription>(
    '/admin/billing/subscriptions',
    status ? { status } : {},
  );
  return (
    <section className="space-y-3" aria-labelledby="subscriptions-heading">
      <h2 id="subscriptions-heading" className="text-lg font-semibold">
        {t('title')}
      </h2>
      <div className="space-y-1.5">
        <Label htmlFor="subscriptions-status">{t('status')}</Label>
        <NativeSelect
          id="subscriptions-status"
          value={status}
          onChange={(event) => setStatus(event.target.value)}
        >
          <option value="">{t('any')}</option>
          {[
            'trial',
            'active',
            'past_due',
            'grace',
            'canceled',
            'suspended',
            'expired',
            'refunded',
          ].map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </NativeSelect>
      </div>
      <PagedList list={list} render={(row) => <SubscriptionRow row={row} />} />
    </section>
  );
}

function PaymentsSection() {
  const t = useTranslations('billing.payments');
  const [status, setStatus] = useState('');
  const list = usePagedList<BillingPayment>('/admin/billing/payments', status ? { status } : {});
  return (
    <section className="space-y-3" aria-labelledby="payments-heading">
      <h2 id="payments-heading" className="text-lg font-semibold">
        {t('title')}
      </h2>
      <div className="space-y-1.5">
        <Label htmlFor="payments-status">{t('status')}</Label>
        <NativeSelect
          id="payments-status"
          value={status}
          onChange={(event) => setStatus(event.target.value)}
        >
          <option value="">{t('any')}</option>
          {['pending', 'succeeded', 'declined', 'canceled', 'refunded', 'partially_refunded'].map(
            (s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ),
          )}
        </NativeSelect>
      </div>
      <PagedList list={list} render={(row) => <PaymentRow row={row} />} />
    </section>
  );
}

function PagedList<T extends { id: string }>({
  list,
  render,
}: {
  list: { items: readonly T[] | null; cursor: string | null; error: unknown; more: () => void };
  render: (row: T) => React.ReactNode;
}) {
  const t = useTranslations('billing');
  if (list.items === null) {
    return list.error ? <ErrorAlert error={list.error} /> : <Skeleton className="h-16 w-full" />;
  }
  return (
    <>
      <ErrorAlert error={list.error} />
      {list.items.length === 0 ? (
        <EmptyState title={t('emptyTitle')} description={t('emptyDescription')} />
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {list.items.map((row) => (
            <li key={row.id} className="p-3">
              {render(row)}
            </li>
          ))}
        </ul>
      )}
      {list.cursor ? (
        <Button type="button" variant="outline" onClick={list.more}>
          {t('more')}
        </Button>
      ) : null}
    </>
  );
}
