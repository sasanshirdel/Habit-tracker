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
  Input,
  Label,
  NativeSelect,
  Skeleton,
} from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useState, type FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type {
  BillingChange,
  BillingCoupon,
  BillingPlan,
  BillingProblemPayment,
  BillingReconciliation,
  BillingWebhookEvent,
} from '@/lib/api/types';
import { formatMinor } from '@/lib/dashboard/money';
import { Code, PagedList, newRequestKey, usePagedList, validReason } from './billing-shared';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { StepUpCancelled, useStepUp } from './step-up-provider';

/**
 * Billing administration part 2 on the Billing page (P10-08, ADR-0095): payment operations
 * (read-only, `payments.read`), coupons (`coupons.read`; create / deactivate with `coupons.write`)
 * and plan draft versions (`plans.write`). Every write goes through `useStepUp`, carries a reason
 * and a fresh per-attempt `requestKey`; the API enforces permissions, step-up and the rules.
 */

/** A whole number of minor units from a text field (no sign, no decimals), else `undefined`. */
export function minorAmountOf(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^\d{1,15}$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

/** The coupon create body from the form, or `null` when the form is not valid. */
export function couponBodyOf(form: CouponForm): Record<string, unknown> | null {
  const code = form.code.trim();
  if (!/^[A-Za-z0-9]{4,32}$/.test(code)) return null;
  const body: Record<string, unknown> = { code };
  if (form.kind === 'percent') {
    const percent = minorAmountOf(form.percentOff);
    if (percent === undefined || percent < 1 || percent > 99) return null;
    body.percentOff = percent;
  } else {
    const irr = form.amountOffIrr.trim() === '' ? undefined : minorAmountOf(form.amountOffIrr);
    const usd = form.amountOffUsd.trim() === '' ? undefined : minorAmountOf(form.amountOffUsd);
    if (form.amountOffIrr.trim() !== '' && (irr === undefined || irr <= 0 || irr % 10 !== 0)) {
      return null;
    }
    if (form.amountOffUsd.trim() !== '' && (usd === undefined || usd <= 0)) return null;
    if (irr === undefined && usd === undefined) return null;
    if (irr !== undefined) body.amountOffIrr = irr;
    if (usd !== undefined) body.amountOffUsd = usd;
  }
  const until = form.validUntil.trim();
  if (until !== '') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return null;
    body.validUntil = until;
  }
  const max = form.maxRedemptions.trim();
  if (max !== '') {
    const n = minorAmountOf(max);
    if (n === undefined || n < 1 || n > 1_000_000) return null;
    body.maxRedemptions = n;
  }
  return body;
}

export interface CouponForm {
  code: string;
  kind: 'percent' | 'fixed';
  percentOff: string;
  amountOffIrr: string;
  amountOffUsd: string;
  validUntil: string;
  maxRedemptions: string;
  reason: string;
}

const EMPTY_COUPON: CouponForm = {
  code: '',
  kind: 'percent',
  percentOff: '',
  amountOffIrr: '',
  amountOffUsd: '',
  validUntil: '',
  maxRedemptions: '',
  reason: '',
};

// ── Operations ──────────────────────────────────────────────────────────────────────────────

export function BillingOperations() {
  const t = useTranslations('billing.operations');
  const dateTime = useDateTime();
  const [summary, setSummary] = useState<BillingReconciliation | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [webhookStatus, setWebhookStatus] = useState('problems');
  const [paymentState, setPaymentState] = useState('failed');
  const webhooks = usePagedList<BillingWebhookEvent>('/admin/billing/operations/webhooks', {
    status: webhookStatus,
  });
  const payments = usePagedList<BillingProblemPayment>('/admin/billing/operations/payments', {
    state: paymentState,
  });

  useEffect(() => {
    let live = true;
    adminApi
      .get<BillingReconciliation>('/admin/billing/operations/reconciliation')
      .then((res) => live && setSummary(res))
      .catch((caught: unknown) => live && setError(caught));
    return () => {
      live = false;
    };
  }, []);

  return (
    <section className="space-y-4" aria-labelledby="operations-heading">
      <h2 id="operations-heading" className="text-lg font-semibold">
        {t('title')}
      </h2>
      <p className="text-sm text-text-secondary">{t('explain')}</p>
      <ErrorAlert error={error} />
      <div className="space-y-1" data-testid="billing-reconciliation">
        <h3 className="font-medium">{t('summaryTitle')}</h3>
        {summary === null ? (
          error ? null : (
            <Skeleton className="h-16 w-full" />
          )
        ) : (
          <>
            <p className="text-xs text-text-secondary">
              {t('asOf', {
                at: dateTime(summary.asOf),
                schedule: summary.schedule,
                maxChecks: summary.policy.maxChecks,
              })}
            </p>
            <ul className="grid gap-1 text-sm md:grid-cols-2">
              <li>{t('pending', { count: summary.payments.pending })}</li>
              <li>{t('dueForCheck', { count: summary.payments.dueForCheck })}</li>
              <li>{t('unreconciled', { count: summary.payments.unreconciled })}</li>
              <li>{t('failedLast7Days', { count: summary.payments.failedLast7Days })}</li>
              {summary.payments.oldestPendingAt ? (
                <li>{t('oldestPending', { at: dateTime(summary.payments.oldestPendingAt) })}</li>
              ) : null}
              <li>{t('webhooksStuck', { count: summary.webhooks.stuck })}</li>
              <li>{t('webhooksFailed', { count: summary.webhooks.failed })}</li>
              <li>{t('webhooksDead', { count: summary.webhooks.dead })}</li>
            </ul>
          </>
        )}
      </div>

      <div className="space-y-3">
        <h3 className="font-medium">{t('webhooksTitle')}</h3>
        <div className="space-y-1.5">
          <Label htmlFor="webhook-status">{t('webhookStatus')}</Label>
          <NativeSelect
            id="webhook-status"
            value={webhookStatus}
            onChange={(event) => setWebhookStatus(event.target.value)}
          >
            {(['problems', 'received', 'failed', 'dead', 'processed', 'ignored'] as const).map(
              (s) => (
                <option key={s} value={s}>
                  {t(`filter.${s}`)}
                </option>
              ),
            )}
          </NativeSelect>
        </div>
        <PagedList list={webhooks} render={(row) => <WebhookRow row={row} />} />
      </div>

      <div className="space-y-3">
        <h3 className="font-medium">{t('paymentsTitle')}</h3>
        <div className="space-y-1.5">
          <Label htmlFor="problem-payment-state">{t('paymentState')}</Label>
          <NativeSelect
            id="problem-payment-state"
            value={paymentState}
            onChange={(event) => setPaymentState(event.target.value)}
          >
            <option value="failed">{t('filter.failedPayments')}</option>
            <option value="unreconciled">{t('filter.unreconciled')}</option>
            <option value="pending">{t('filter.pendingPayments')}</option>
          </NativeSelect>
        </div>
        <PagedList list={payments} render={(row) => <ProblemPaymentRow row={row} />} />
      </div>
    </section>
  );
}

function WebhookRow({ row }: { row: BillingWebhookEvent }) {
  const t = useTranslations('billing.operations');
  const locale = useLocale();
  const dateTime = useDateTime();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Code>{row.status}</Code>
      <Code>{row.kind}</Code>
      <Code>{row.provider}</Code>
      {row.amountMinor !== null && row.currency ? (
        <span>{formatMinor(String(row.amountMinor), row.currency, locale)}</span>
      ) : null}
      {row.errorCode ? <Code>{row.errorCode}</Code> : null}
      {row.errorCode === 'refund_reversed' ? (
        <span
          className="rounded-sm border border-danger/60 px-1.5 text-xs text-danger"
          data-testid="refund-reversed"
        >
          {t('refundReversed')}
        </span>
      ) : null}
      <span className="text-text-secondary">{t('attempts', { count: row.attempts })}</span>
      <span className="text-text-secondary">{dateTime(row.receivedAt)}</span>
      <Code>{row.providerEventId}</Code>
      {row.userId ? <Code>{row.userId}</Code> : null}
    </div>
  );
}

function ProblemPaymentRow({ row }: { row: BillingProblemPayment }) {
  const t = useTranslations('billing.operations');
  const locale = useLocale();
  const dateTime = useDateTime();
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="font-medium">
        {formatMinor(String(row.amountMinor), row.currency, locale)}
      </span>
      <Code>{row.status}</Code>
      <Code>{row.provider}</Code>
      {row.failureCode ? <Code>{row.failureCode}</Code> : null}
      <span className="text-text-secondary">{t('checks', { count: row.checkAttempts })}</span>
      <span className="text-text-secondary">{dateTime(row.createdAt)}</span>
      <Code>{row.providerRef}</Code>
      <Code>{row.userId}</Code>
    </div>
  );
}

// ── Coupons ─────────────────────────────────────────────────────────────────────────────────

export function CouponsSection({ canWrite }: { canWrite: boolean }) {
  const t = useTranslations('billing.coupons');
  const locale = useLocale();
  const withStepUp = useStepUp();
  const [items, setItems] = useState<readonly BillingCoupon[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<CouponForm>(EMPTY_COUPON);
  const [createKey, setCreateKey] = useState(newRequestKey);
  const [invalid, setInvalid] = useState<'form' | 'reason' | null>(null);
  const [stopping, setStopping] = useState<BillingCoupon | null>(null);
  const [stopReason, setStopReason] = useState('');
  const [stopKey, setStopKey] = useState(newRequestKey);

  useEffect(() => {
    let live = true;
    adminApi
      .get<{ items: BillingCoupon[] }>('/admin/billing/coupons')
      .then((res) => live && setItems(res.items))
      .catch((caught: unknown) => live && setError(caught));
    return () => {
      live = false;
    };
  }, []);

  function upsert(coupon: BillingCoupon) {
    setItems((list) => {
      const rest = (list ?? []).filter((c) => c.id !== coupon.id);
      return list?.some((c) => c.id === coupon.id)
        ? (list ?? []).map((c) => (c.id === coupon.id ? coupon : c))
        : [coupon, ...rest];
    });
  }

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    const body = couponBodyOf(form);
    if (body === null) return setInvalid('form');
    if (!validReason(form.reason)) return setInvalid('reason');
    setInvalid(null);
    setBusy(true);
    setError(null);
    try {
      const res = await withStepUp(() =>
        adminApi.post<BillingChange<BillingCoupon>>('/admin/billing/coupons', {
          ...body,
          reason: form.reason.trim(),
          requestKey: createKey,
        }),
      );
      upsert(res.item);
      setForm(EMPTY_COUPON);
      setCreateKey(newRequestKey());
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function onDeactivate() {
    if (!stopping) return;
    if (!validReason(stopReason)) {
      setStopping(null);
      return setInvalid('reason');
    }
    setBusy(true);
    setError(null);
    try {
      const res = await withStepUp(() =>
        adminApi.post<BillingChange<BillingCoupon>>(
          `/admin/billing/coupons/${stopping.id}/deactivate`,
          { reason: stopReason.trim(), requestKey: stopKey },
        ),
      );
      upsert(res.item);
      setStopReason('');
      setStopKey(newRequestKey());
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setStopping(null);
      setBusy(false);
    }
  }

  const amounts = (c: BillingCoupon) =>
    [
      c.amountOffIrr !== null ? formatMinor(String(c.amountOffIrr), 'IRR', locale) : null,
      c.amountOffUsd !== null ? formatMinor(String(c.amountOffUsd), 'USD', locale) : null,
    ]
      .filter((x): x is string => x !== null)
      .join(' · ');

  return (
    <section className="space-y-3" aria-labelledby="coupons-heading">
      <h2 id="coupons-heading" className="text-lg font-semibold">
        {t('title')}
      </h2>
      <p className="text-sm text-text-secondary">{t('explain')}</p>
      <ErrorAlert error={error} />
      {items === null ? (
        error ? null : (
          <Skeleton className="h-16 w-full" />
        )
      ) : (
        <ul
          className="divide-y divide-border rounded-md border border-border text-sm"
          data-testid="billing-coupons"
        >
          {items.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Code>{c.code}</Code>
                <span>
                  {c.kind === 'percent'
                    ? t('percent', { percent: c.percentOff ?? 0 })
                    : t('fixed', { amounts: amounts(c) })}
                </span>
                <span className="text-text-secondary">
                  {t('used', {
                    redeemed: c.redeemed,
                    claimed: c.claimed,
                    max: c.maxRedemptions === null ? 'none' : String(c.maxRedemptions),
                  })}
                </span>
                {c.validUntil ? (
                  <span className="text-text-secondary">{t('until', { day: c.validUntil })}</span>
                ) : null}
                <span className={c.active ? 'text-accent' : 'text-text-secondary'}>
                  {c.active ? t('active') : t('inactive')}
                </span>
              </div>
              {canWrite && c.active ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setStopping(c)}
                >
                  {t('deactivate')}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {canWrite ? (
        <form onSubmit={onCreate} className="space-y-3" noValidate>
          <h3 className="font-medium">{t('createTitle')}</h3>
          <div className="grid gap-3 md:grid-cols-3">
            <Field id="coupon-code" label={t('code')}>
              <Input
                id="coupon-code"
                dir="ltr"
                value={form.code}
                maxLength={32}
                onChange={(e) => setForm({ ...form, code: e.target.value })}
              />
            </Field>
            <Field id="coupon-kind" label={t('kind')}>
              <NativeSelect
                id="coupon-kind"
                value={form.kind}
                onChange={(e) =>
                  setForm({ ...form, kind: e.target.value === 'fixed' ? 'fixed' : 'percent' })
                }
              >
                <option value="percent">{t('kindPercent')}</option>
                <option value="fixed">{t('kindFixed')}</option>
              </NativeSelect>
            </Field>
            {form.kind === 'percent' ? (
              <Field id="coupon-percent" label={t('percentOff')}>
                <Input
                  id="coupon-percent"
                  dir="ltr"
                  inputMode="numeric"
                  value={form.percentOff}
                  onChange={(e) => setForm({ ...form, percentOff: e.target.value })}
                />
              </Field>
            ) : (
              <>
                <Field id="coupon-irr" label={t('amountIrr')}>
                  <Input
                    id="coupon-irr"
                    dir="ltr"
                    inputMode="numeric"
                    value={form.amountOffIrr}
                    onChange={(e) => setForm({ ...form, amountOffIrr: e.target.value })}
                  />
                </Field>
                <Field id="coupon-usd" label={t('amountUsd')}>
                  <Input
                    id="coupon-usd"
                    dir="ltr"
                    inputMode="numeric"
                    value={form.amountOffUsd}
                    onChange={(e) => setForm({ ...form, amountOffUsd: e.target.value })}
                  />
                </Field>
              </>
            )}
            <Field id="coupon-until" label={t('validUntil')}>
              <Input
                id="coupon-until"
                dir="ltr"
                value={form.validUntil}
                onChange={(e) => setForm({ ...form, validUntil: e.target.value })}
              />
            </Field>
            <Field id="coupon-max" label={t('maxRedemptions')}>
              <Input
                id="coupon-max"
                dir="ltr"
                inputMode="numeric"
                value={form.maxRedemptions}
                onChange={(e) => setForm({ ...form, maxRedemptions: e.target.value })}
              />
            </Field>
            <Field id="coupon-reason" label={t('reason')}>
              <Input
                id="coupon-reason"
                maxLength={200}
                value={form.reason}
                aria-invalid={invalid === 'reason' || undefined}
                onChange={(e) => setForm({ ...form, reason: e.target.value })}
              />
            </Field>
          </div>
          {invalid === 'form' ? <Alert tone="danger">{t('invalid')}</Alert> : null}
          {invalid === 'reason' ? <Alert tone="danger">{t('reasonInvalid')}</Alert> : null}
          <Button type="submit" disabled={busy}>
            {t('create')}
          </Button>
        </form>
      ) : null}

      <Dialog open={stopping !== null} onOpenChange={(open) => !open && setStopping(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('confirmTitle')}</DialogTitle>
            <DialogDescription>{t('confirmDescription')}</DialogDescription>
          </DialogHeader>
          <Field id="coupon-stop-reason" label={t('reason')}>
            <Input
              id="coupon-stop-reason"
              maxLength={200}
              value={stopReason}
              onChange={(e) => setStopReason(e.target.value)}
            />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setStopping(null)}>
              {t('cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={busy}
              onClick={() => void onDeactivate()}
            >
              {t('confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

// ── Plan draft versions ─────────────────────────────────────────────────────────────────────

type Price = BillingPlan['versions'][number]['prices'][number];

/**
 * Draft controls of one plan (`plans.write`): with no draft, a form for a new draft version —
 * the published version's prices, editable in integer minor units with an on-sale switch, plus
 * notes and a reason (entitlements are copied; the API also takes entitlement changes); with a
 * draft, Publish and Discard behind a confirmation with a reason.
 */
export function PlanDraftControls({
  plan,
  onChange,
}: {
  plan: BillingPlan;
  onChange: (plan: BillingPlan) => void;
}) {
  const t = useTranslations('billing.drafts');
  const tp = useTranslations('billing.plans');
  const withStepUp = useStepUp();
  const draft = plan.versions.find((v) => v.status === 'draft') ?? null;
  const base = plan.versions.find((v) => v.status === 'published') ?? plan.versions[0] ?? null;
  const [open, setOpen] = useState(false);
  const [prices, setPrices] = useState<{ price: Price; amount: string; active: boolean }[]>([]);
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const [confirm, setConfirm] = useState<'publish' | 'discard' | null>(null);
  const [invalid, setInvalid] = useState<'amount' | 'reason' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  function start() {
    setPrices(
      (base?.prices ?? []).map((price) => ({
        price,
        amount: String(price.amountMinor),
        active: price.active && !price.placeholder,
      })),
    );
    setOpen(true);
  }

  async function run(action: () => Promise<BillingChange<BillingPlan>>) {
    setBusy(true);
    setError(null);
    try {
      const res = await withStepUp(action);
      onChange(res.item);
      setReason('');
      setNotes('');
      setRequestKey(newRequestKey());
      setOpen(false);
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  }

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    const amounts = prices.map((p) => minorAmountOf(p.amount));
    if (amounts.some((a) => a === undefined)) return setInvalid('amount');
    if (!validReason(reason)) return setInvalid('reason');
    setInvalid(null);
    await run(() =>
      adminApi.post<BillingChange<BillingPlan>>(`/admin/billing/plans/${plan.key}/drafts`, {
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        prices: prices.map((p, i) => ({
          currency: p.price.currency,
          interval: p.price.interval,
          amountMinor: amounts[i]!,
          active: p.active,
        })),
        reason: reason.trim(),
        requestKey,
      }),
    );
  }

  async function onConfirm() {
    if (!draft || confirm === null) return;
    if (!validReason(reason)) {
      setConfirm(null);
      return setInvalid('reason');
    }
    setInvalid(null);
    const path = `/admin/billing/plans/versions/${draft.id}/${confirm}`;
    await run(() =>
      adminApi.post<BillingChange<BillingPlan>>(path, { reason: reason.trim(), requestKey }),
    );
  }

  const intervalLabel = (interval: string) =>
    tp(`interval.${interval === 'year' ? 'year' : interval === 'lifetime' ? 'lifetime' : 'month'}`);

  return (
    <div className="mt-3 space-y-3 border-t border-border pt-3">
      <ErrorAlert error={error} />
      {plan.key === 'free' ? (
        <p className="text-xs text-text-secondary">{t('freeWarning')}</p>
      ) : null}
      {draft ? (
        <div className="space-y-3">
          <h3 className="font-medium">{t('draftTitle', { version: draft.version })}</h3>
          <p className="text-xs text-text-secondary">{t('draftExplain')}</p>
          <Field id={`draft-reason-${plan.key}`} label={t('reason')}>
            <Input
              id={`draft-reason-${plan.key}`}
              maxLength={200}
              value={reason}
              aria-invalid={invalid === 'reason' || undefined}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
          {invalid === 'reason' ? <Alert tone="danger">{t('reasonInvalid')}</Alert> : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={busy} onClick={() => setConfirm('publish')}>
              {t('publish')}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setConfirm('discard')}
            >
              {t('discard')}
            </Button>
          </div>
        </div>
      ) : open ? (
        <form onSubmit={onCreate} className="space-y-3" noValidate>
          <h3 className="font-medium">{t('newDraft')}</h3>
          {prices.length > 0 ? (
            <div className="space-y-2">
              <p className="text-xs text-text-secondary">{t('pricesTitle')}</p>
              {prices.map((p, i) => {
                const id = `draft-${plan.key}-${p.price.currency}-${p.price.interval}`;
                return (
                  <div key={id} className="grid gap-3 md:grid-cols-2">
                    <Field
                      id={id}
                      label={t('amount', {
                        currency: p.price.currency,
                        interval: intervalLabel(p.price.interval),
                      })}
                    >
                      <Input
                        id={id}
                        dir="ltr"
                        inputMode="numeric"
                        value={p.amount}
                        aria-invalid={
                          (invalid === 'amount' && minorAmountOf(p.amount) === undefined) ||
                          undefined
                        }
                        onChange={(e) =>
                          setPrices((list) =>
                            list.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)),
                          )
                        }
                      />
                    </Field>
                    <Field id={`${id}-sale`} label={t('onSale')}>
                      <NativeSelect
                        id={`${id}-sale`}
                        value={p.active ? 'yes' : 'no'}
                        onChange={(e) =>
                          setPrices((list) =>
                            list.map((x, j) =>
                              j === i ? { ...x, active: e.target.value === 'yes' } : x,
                            ),
                          )
                        }
                      >
                        <option value="yes">{t('yes')}</option>
                        <option value="no">{t('no')}</option>
                      </NativeSelect>
                    </Field>
                  </div>
                );
              })}
            </div>
          ) : null}
          <div className="grid gap-3 md:grid-cols-2">
            <Field id={`draft-notes-${plan.key}`} label={t('notes')}>
              <Input
                id={`draft-notes-${plan.key}`}
                maxLength={500}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </Field>
            <Field id={`draft-new-reason-${plan.key}`} label={t('reason')}>
              <Input
                id={`draft-new-reason-${plan.key}`}
                maxLength={200}
                value={reason}
                aria-invalid={invalid === 'reason' || undefined}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
          </div>
          {invalid === 'amount' ? <Alert tone="danger">{t('amountInvalid')}</Alert> : null}
          {invalid === 'reason' ? <Alert tone="danger">{t('reasonInvalid')}</Alert> : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy}>
              {t('create')}
            </Button>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              {t('cancel')}
            </Button>
          </div>
        </form>
      ) : (
        <Button type="button" variant="outline" onClick={start}>
          {t('newDraft')}
        </Button>
      )}

      <Dialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {confirm === 'discard' ? t('discardTitle') : t('publishTitle')}
            </DialogTitle>
            <DialogDescription>
              {confirm === 'discard' ? t('discardDescription') : t('publishDescription')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirm(null)}>
              {t('cancel')}
            </Button>
            <Button type="button" disabled={busy} onClick={() => void onConfirm()}>
              {t('confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
