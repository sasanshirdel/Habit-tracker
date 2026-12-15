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
import { useEffect, useState } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import { detailsReasonOf, isApiError } from '@/lib/api/errors';
import {
  BILLING_REFUND_REASON_CODES,
  type BillingChange,
  type BillingPayment,
  type BillingRefund,
  type BillingRefundReasonCode,
  type BillingRefundRequest,
} from '@/lib/api/types';
import { CURRENCY_EXPONENT, formatMinor } from '@/lib/dashboard/money';
import { Code, newRequestKey, validReason } from './billing-shared';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { StepUpCancelled, useStepUp } from './step-up-provider';

/**
 * Refunds in the admin console (P9-10 part 2, piece B; API: ADR-0102). Reads need
 * `payments.read` (each payment's refund history on demand, and the recent refunds); the refund
 * dialog shows only with `payments.refund` (interim Owner only, decision #92) and goes through
 * `useStepUp`. One request key per dialog: a retry after an outage (503 `PAYMENT_UNAVAILABLE`, a
 * network error or a timeout) re-sends the same body with the same key, so it can never refund
 * twice; the attempt stays locked until it succeeds or is refused. The amounts shown here are
 * hints: the server computes what is still refundable and refuses more. Final states come only
 * from signed provider webhooks (ADR-0101).
 */

/** Payment statuses the server accepts a refund for. */
const REFUNDABLE_PAYMENT_STATUSES = ['succeeded', 'partially_refunded'];
/** Payment statuses that can have refunds to show. */
const PAYMENT_STATUSES_WITH_REFUNDS = ['succeeded', 'partially_refunded', 'refunded'];
/** Refund statuses whose amount counts against the payment (ADR-0101). */
const HOLDING_STATUSES = ['requested', 'pending', 'succeeded'];
/** Refund statuses a person should look at: failed / canceled, or never confirmed by Stripe. */
const REVIEW_STATUSES = ['requested', 'failed', 'canceled'];
/** Refusal reasons (`details.reason` of `ADMIN_REFUND_REFUSED`) with their own message. */
const REFUSAL_REASONS = [
  'payment_not_found',
  'not_refundable',
  'provider_not_supported',
  'partial_not_supported',
  'invalid_amount',
  'exceeds_refundable',
  'request_key_reused',
  'invalid_request',
  'provider_refused',
] as const;
/** Error codes after which the request may or may not have reached the provider. */
const UNCERTAIN_CODES = [
  'PAYMENT_UNAVAILABLE',
  'SERVICE_UNAVAILABLE',
  'NETWORK_ERROR',
  'TIMEOUT',
  'INVALID_RESPONSE',
  'INTERNAL_ERROR',
];

/** Whether a payment's refund history is worth a button (settled payments only). */
export function paymentHasRefunds(payment: Pick<BillingPayment, 'status'>): boolean {
  return PAYMENT_STATUSES_WITH_REFUNDS.includes(payment.status);
}

/**
 * What is still refundable, in minor units, as the server computes it: the payment minus the
 * larger of its refunded amount and every refund that holds money. 0 for an unsettled payment.
 */
export function refundableMinor(
  payment: Pick<BillingPayment, 'status' | 'amountMinor' | 'refundedMinor'>,
  refunds: readonly Pick<BillingRefund, 'status' | 'amountMinor'>[],
): number {
  if (!REFUNDABLE_PAYMENT_STATUSES.includes(payment.status)) return 0;
  const held = refunds
    .filter((r) => HOLDING_STATUSES.includes(r.status))
    .reduce((sum, r) => sum + r.amountMinor, 0);
  return Math.max(0, payment.amountMinor - Math.max(held, payment.refundedMinor));
}

const DIGITS: Readonly<Record<string, string>> = Object.fromEntries(
  [...'۰۱۲۳۴۵۶۷۸۹', ...'٠١٢٣٤٥٦٧٨٩'].map((d, i) => [d, String(i % 10)]),
);

/**
 * An amount typed in major units (`12.5` USD; whole rials for IRR) as exact integer minor units,
 * by string arithmetic — never a floating-point multiplication. Persian / Arabic digits and the
 * Arabic decimal separator are accepted. `undefined` when it is not a positive amount with at most
 * the currency's decimals.
 */
export function majorToMinor(text: string, currency: string): number | undefined {
  const exponent = CURRENCY_EXPONENT[currency] ?? 2;
  const ascii = [...text.trim()].map((c) => DIGITS[c] ?? (c === '٫' ? '.' : c)).join('');
  const match = /^(\d{1,15})(?:\.(\d+))?$/.exec(ascii);
  if (!match) return undefined;
  const fraction = match[2] ?? '';
  if (fraction.length > exponent) return undefined;
  const minor = Number(`${match[1]}${fraction.padEnd(exponent, '0')}`);
  return Number.isSafeInteger(minor) && minor > 0 ? minor : undefined;
}

/** A refund reason: 3–200 characters on one line (the API also refuses markup / controls). */
export function validRefundReason(text: string): boolean {
  return validReason(text) && !/[\r\n]/.test(text.trim());
}

type RefusalReason = (typeof REFUSAL_REASONS)[number];
const REFUND_STATUSES = ['requested', 'pending', 'succeeded', 'failed', 'canceled'] as const;
const SHOWN_REASON_CODES = [...BILLING_REFUND_REASON_CODES, 'other'] as const;

const isOneOf = <T extends string>(list: readonly T[], value: string | null): value is T =>
  value !== null && (list as readonly string[]).includes(value);

/** The message key (under `billing.refunds`) for a failed refund request, else `null`. */
export function refundErrorKey(error: unknown): `refused.${RefusalReason}` | 'outage' | null {
  if (!isApiError(error)) return null;
  if (error.code === 'ADMIN_REFUND_REFUSED') {
    const reason = detailsReasonOf(error) ?? null;
    return isOneOf(REFUSAL_REASONS, reason) ? `refused.${reason}` : null;
  }
  return isUncertain(error) ? 'outage' : null;
}

function isUncertain(error: unknown): boolean {
  return (
    isApiError(error) &&
    (UNCERTAIN_CODES.includes(error.code) || (error.status !== undefined && error.status >= 500))
  );
}

const TEXTAREA =
  'w-full min-w-0 rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-invalid:border-danger disabled:opacity-50 md:text-sm';

// ── One refund ──────────────────────────────────────────────────────────────────────────────

export function RefundRow({ row, showPayment }: { row: BillingRefund; showPayment?: boolean }) {
  const t = useTranslations('billing.refunds');
  const locale = useLocale();
  const dateTime = useDateTime();
  const review = REVIEW_STATUSES.includes(row.status);
  const status = row.status;
  const code = row.reasonCode;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-review={review || undefined}>
      <span className="font-medium">
        {formatMinor(String(row.amountMinor), row.currency, locale)}
      </span>
      <span className={review ? 'font-medium text-danger' : 'text-text-secondary'}>
        {isOneOf(REFUND_STATUSES, status) ? t(`status.${status}`) : status}
      </span>
      {review ? (
        <span className="rounded-sm border border-danger/60 px-1.5 text-xs text-danger">
          {t('review')}
        </span>
      ) : null}
      {code ? (
        <span className="text-text-secondary">
          {isOneOf(SHOWN_REASON_CODES, code) ? t(`reasonCode.${code}`) : code}
        </span>
      ) : null}
      <span className="text-text-secondary">
        {row.origin === 'provider' ? t('origin.provider') : t('origin.api')}
      </span>
      {row.failureCode ? <Code>{row.failureCode}</Code> : null}
      <span className="text-text-secondary">{dateTime(row.createdAt)}</span>
      {row.settledAt ? (
        <span className="text-text-secondary">{t('settled', { at: dateTime(row.settledAt) })}</span>
      ) : null}
      {row.providerRefundRef ? <Code>{row.providerRefundRef}</Code> : null}
      {showPayment ? <Code>{row.paymentId}</Code> : null}
      {row.requestedBy ? <Code>{row.requestedBy}</Code> : null}
    </div>
  );
}

// ── A payment's refunds ─────────────────────────────────────────────────────────────────────

/**
 * The refund history of one payment, loaded when opened (`payments.read`; an audited read), with
 * the refund dialog for `payments.refund`. Zarinpal payments get an explanation instead.
 */
export function PaymentRefunds({
  payment,
  canRefund,
}: {
  payment: BillingPayment;
  canRefund: boolean;
}) {
  const t = useTranslations('billing.refunds');
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<readonly BillingRefund[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [dialog, setDialog] = useState(false);
  const [held, setHeld] = useState<BillingRefundRequest | null>(null);
  const [notice, setNotice] = useState<'requested' | 'replayed' | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    adminApi
      .get<{ items: BillingRefund[] }>(`/admin/billing/payments/${payment.id}/refunds`)
      .then((res) => live && setItems(res.items))
      .catch((caught: unknown) => live && setError(caught));
    return () => {
      live = false;
    };
  }, [open, payment.id]);

  const remaining = items === null ? 0 : refundableMinor(payment, items);
  const zarinpal = payment.provider === 'zarinpal';

  function onDone(result: BillingChange<BillingRefund>) {
    setItems((list) => [result.item, ...(list ?? []).filter((r) => r.id !== result.item.id)]);
    setHeld(null);
    setDialog(false);
    setNotice(result.changed ? 'requested' : 'replayed');
  }

  return (
    <div className="mt-2 space-y-2">
      <Button
        type="button"
        variant="outline"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? t('hide') : t('show')}
      </Button>
      {open ? (
        <div className="space-y-2 border-s-2 border-border ps-3" data-testid="payment-refunds">
          <ErrorAlert error={error} />
          {notice ? <Alert tone="success">{t(notice)}</Alert> : null}
          {items === null ? (
            error ? null : (
              <Skeleton className="h-10 w-full" />
            )
          ) : (
            <>
              {items.length === 0 ? (
                <p className="text-text-secondary">{t('none')}</p>
              ) : (
                <ul className="space-y-1">
                  {items.map((row) => (
                    <li key={row.id}>
                      <RefundRow row={row} />
                    </li>
                  ))}
                </ul>
              )}
              {REFUNDABLE_PAYMENT_STATUSES.includes(payment.status) ? (
                <p className="text-text-secondary">
                  {t('refundable', {
                    amount: formatMinor(String(remaining), payment.currency, locale),
                  })}
                </p>
              ) : null}
              {canRefund && zarinpal ? (
                <p className="text-xs text-text-secondary">{t('zarinpal')}</p>
              ) : null}
              {canRefund && !zarinpal && (remaining > 0 || held !== null) ? (
                <Button
                  type="button"
                  variant="danger"
                  onClick={() => {
                    setNotice(null);
                    setDialog(true);
                  }}
                >
                  {held ? t('retryOpen') : t('refund')}
                </Button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {dialog ? (
        <RefundDialog
          payment={payment}
          remainingMinor={remaining}
          held={held}
          onHeld={setHeld}
          onDone={onDone}
          onClose={() => setDialog(false)}
        />
      ) : null}
    </div>
  );
}

// ── The refund dialog ───────────────────────────────────────────────────────────────────────

/**
 * Full or partial refund: amount in major units (converted exactly to minor units, at most what is
 * still refundable), Stripe's reason code, the admin's reason, a confirmation step, then the
 * request through step-up. Mounted per opening, so each opening has its own request key — except
 * an attempt held by an outage (`held`), which is retried unchanged with its own key.
 */
function RefundDialog({
  payment,
  remainingMinor,
  held,
  onHeld,
  onDone,
  onClose,
}: {
  payment: BillingPayment;
  remainingMinor: number;
  held: BillingRefundRequest | null;
  onHeld: (attempt: BillingRefundRequest) => void;
  onDone: (result: BillingChange<BillingRefund>) => void;
  onClose: () => void;
}) {
  const t = useTranslations('billing.refunds');
  const locale = useLocale();
  const withStepUp = useStepUp();
  const [requestKey, setRequestKey] = useState(() => held?.requestKey ?? newRequestKey());
  const [locked, setLocked] = useState<BillingRefundRequest | null>(held);
  const [kind, setKind] = useState<'full' | 'partial'>('full');
  const [amount, setAmount] = useState('');
  const [reasonCode, setReasonCode] = useState<BillingRefundReasonCode>('requested_by_customer');
  const [reason, setReason] = useState('');
  const [step, setStep] = useState<'form' | 'confirm'>(held ? 'confirm' : 'form');
  const [invalid, setInvalid] = useState<'amount' | 'reason' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const money = (minor: number) => formatMinor(String(minor), payment.currency, locale);
  const max = money(remainingMinor);
  const decimals = CURRENCY_EXPONENT[payment.currency] ?? 2;

  /** The request from the form (pure), or which field is wrong. */
  function build(): BillingRefundRequest | 'amount' | 'reason' {
    let amountMinor: number | undefined;
    if (kind === 'partial') {
      amountMinor = majorToMinor(amount, payment.currency);
      if (amountMinor === undefined || amountMinor > remainingMinor) return 'amount';
    }
    if (!validRefundReason(reason)) return 'reason';
    return {
      ...(amountMinor !== undefined ? { amountMinor } : {}),
      reasonCode,
      reason: reason.trim(),
      requestKey,
    };
  }

  /** The form's request, or `null` after showing which field is wrong. */
  function body(): BillingRefundRequest | null {
    const built = build();
    if (typeof built === 'string') {
      setInvalid(built);
      return null;
    }
    setInvalid(null);
    return built;
  }

  const built = locked ?? (step === 'confirm' ? build() : null);
  const attempt = typeof built === 'string' ? null : built;

  async function submit() {
    const request = locked ?? body();
    if (request === null) return setStep('form');
    setBusy(true);
    setError(null);
    try {
      const res = await withStepUp(() =>
        adminApi.post<BillingChange<BillingRefund>>(
          `/admin/billing/payments/${payment.id}/refunds`,
          request,
        ),
      );
      onDone(res);
    } catch (caught) {
      if (caught instanceof StepUpCancelled) return;
      setError(caught);
      if (isUncertain(caught)) {
        // The provider may have the request: keep this exact body and key for the retry.
        setLocked(request);
        onHeld(request);
      } else {
        // Refused before anything was held: a corrected attempt gets a fresh key.
        setLocked(null);
        setRequestKey(newRequestKey());
        setStep('form');
      }
    } finally {
      setBusy(false);
    }
  }

  const errorKey = refundErrorKey(error);

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{step === 'confirm' ? t('confirmTitle') : t('dialogTitle')}</DialogTitle>
          <DialogDescription>
            {t('dialogDescription', {
              amount: money(payment.amountMinor),
              provider: payment.provider,
              refundable: max,
            })}
          </DialogDescription>
        </DialogHeader>
        {error ? (
          errorKey ? (
            <Alert tone="danger">{t(errorKey)}</Alert>
          ) : (
            <ErrorAlert error={error} />
          )
        ) : null}
        {step === 'form' ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="refund-kind">{t('kind')}</Label>
              <NativeSelect
                id="refund-kind"
                value={kind}
                onChange={(e) => setKind(e.target.value === 'partial' ? 'partial' : 'full')}
              >
                <option value="full">{t('kindFull', { amount: max })}</option>
                <option value="partial">{t('kindPartial')}</option>
              </NativeSelect>
            </div>
            {kind === 'partial' ? (
              <div className="space-y-1.5">
                <Label htmlFor="refund-amount">
                  {t('amount', { currency: payment.currency, max })}
                </Label>
                <Input
                  id="refund-amount"
                  dir="ltr"
                  inputMode="decimal"
                  value={amount}
                  aria-invalid={invalid === 'amount' || undefined}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="refund-reason-code">{t('reasonCodeLabel')}</Label>
              <NativeSelect
                id="refund-reason-code"
                value={reasonCode}
                onChange={(e) =>
                  setReasonCode(
                    BILLING_REFUND_REASON_CODES.find((c) => c === e.target.value) ??
                      'requested_by_customer',
                  )
                }
              >
                {BILLING_REFUND_REASON_CODES.map((code) => (
                  <option key={code} value={code}>
                    {t(`reasonCode.${code}`)}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="refund-reason">{t('reason')}</Label>
              <textarea
                id="refund-reason"
                className={TEXTAREA}
                rows={2}
                maxLength={200}
                value={reason}
                aria-invalid={invalid === 'reason' || undefined}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
            {invalid === 'amount' ? (
              <Alert tone="danger">{t('amountInvalid', { max, decimals })}</Alert>
            ) : null}
            {invalid === 'reason' ? <Alert tone="danger">{t('reasonInvalid')}</Alert> : null}
          </div>
        ) : attempt ? (
          <dl className="space-y-1 text-sm" data-testid="refund-summary">
            <div>
              <dt className="inline font-medium">{t('summaryAmount')}: </dt>
              <dd className="inline">
                {attempt.amountMinor !== undefined
                  ? money(attempt.amountMinor)
                  : t('summaryAmountFull', { amount: max })}
              </dd>
            </div>
            <div>
              <dt className="inline font-medium">{t('reasonCodeLabel')}: </dt>
              <dd className="inline">{t(`reasonCode.${attempt.reasonCode}`)}</dd>
            </div>
            <div>
              <dt className="inline font-medium">{t('summaryReason')}: </dt>
              <dd className="inline">{attempt.reason}</dd>
            </div>
            <p className="text-text-secondary">{locked ? t('heldExplain') : t('confirmWarning')}</p>
          </dl>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            {t('cancel')}
          </Button>
          {step === 'form' ? (
            <Button type="button" onClick={() => body() !== null && setStep('confirm')}>
              {t('next')}
            </Button>
          ) : (
            <>
              {locked ? null : (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setStep('form')}
                >
                  {t('back')}
                </Button>
              )}
              <Button type="button" variant="danger" disabled={busy} onClick={() => void submit()}>
                {locked ? t('retry') : t('confirm')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Recent refunds ──────────────────────────────────────────────────────────────────────────

/** The newest refunds across all payments (`payments.read`; an audited read). */
export function RecentRefundsSection() {
  const t = useTranslations('billing.refunds');
  const [items, setItems] = useState<readonly BillingRefund[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    adminApi
      .get<{ items: BillingRefund[] }>('/admin/billing/refunds', { limit: 50 })
      .then((res) => live && setItems(res.items))
      .catch((caught: unknown) => live && setError(caught));
    return () => {
      live = false;
    };
  }, []);

  const review = items?.filter((r) => REVIEW_STATUSES.includes(r.status)).length ?? 0;

  return (
    <section className="space-y-3" aria-labelledby="refunds-heading">
      <h2 id="refunds-heading" className="text-lg font-semibold">
        {t('recentTitle')}
      </h2>
      <p className="text-sm text-text-secondary">{t('recentExplain')}</p>
      <ErrorAlert error={error} />
      {items === null ? (
        error ? null : (
          <Skeleton className="h-16 w-full" />
        )
      ) : items.length === 0 ? (
        <p className="text-sm text-text-secondary">{t('noneRecent')}</p>
      ) : (
        <>
          {review > 0 ? <Alert tone="danger">{t('reviewCount', { count: review })}</Alert> : null}
          <ul
            className="divide-y divide-border rounded-md border border-border text-sm"
            data-testid="recent-refunds"
          >
            {items.map((row) => (
              <li key={row.id} className="p-3">
                <RefundRow row={row} showPayment />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
