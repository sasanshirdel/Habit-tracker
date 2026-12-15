'use client';

import type {
  AccountPlan,
  BillingPaymentView,
  CatalogPlan,
  CheckoutRefusalReason,
  PlanCurrency,
} from '@habit/shared-types';
import { COUPON_VALIDATION_LIMITS, normalizeCouponCode } from '@habit/shared-validation';
import { Alert, Button, EmptyState, Input, Label, NativeSelect, Skeleton } from '@habit/ui';
import { CreditCardIcon, ReceiptTextIcon } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useSystemStatus } from '@/components/system/system-status-provider';
import { QueryError } from '@/components/status/query-error';
import { useDateDisplay } from '@/lib/account/preferences';
import { useErrorMessage } from '@/lib/api/error-messages';
import { formatMoney } from '@/lib/billing/money';
import { goToProvider } from '@/lib/billing/navigate';
import {
  pendingPayment,
  useAccountPlan,
  useCancelSubscription,
  useCheckoutOptions,
  useOpenPortal,
  usePayment,
  usePayments,
  usePlanCatalog,
  useResumeSubscription,
  useStartCheckout,
  type CheckoutChoice,
} from '@/lib/billing/queries';
import {
  checkoutBlockedReason,
  defaultCurrency,
  offeredCurrencies,
  paidPlans,
  pricesIn,
  refusalReason,
  returnOutcome,
  safeProviderUrl,
  subscriptionActions,
} from '@/lib/billing/state';
import { useRouter } from '@/lib/i18n/navigation';
import { isModuleAvailable } from '@/lib/system/status';

function subscribeOnline(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

/** Payment actions need a connection (#84): they are disabled, never queued, while offline. */
function useOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
}

function useMoney() {
  const t = useTranslations('settings.billing');
  const locale = useLocale();
  return (amountMinor: number, currency: PlanCurrency) =>
    formatMoney(amountMinor, currency, locale, (amount) => t('money.toman', { amount }));
}

function useDate() {
  const format = useFormatter();
  const display = useDateDisplay();
  return (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', ...display });
}

/**
 * The customer billing page (backlog P9-08 part 2, ADR-0100) on `/{locale}/settings/billing`:
 * the current plan and its state (incl. past due and grace), the paid plans with server prices,
 * checkout (the browser goes to the provider page the API returns), the result after the provider
 * sends the browser back (asked from the API until settled — the address's `?payment=` is never
 * trusted), cancel / resume / provider portal and the payment history. The API decides
 * everything; this page only shows it. Buying hides while the `payments` module is off and is
 * disabled for currencies without an open gateway (ADR-0091, ADR-0092).
 */
export function BillingView() {
  const params = useSearchParams();
  const returned = params.get('payment') !== null;
  return (
    <div className="flex flex-col gap-6" data-billing-view="">
      {returned ? <ReturnStatus /> : null}
      <CurrentPlanCard />
      <PlansSection />
      <HistorySection />
    </div>
  );
}

function ReturnStatus() {
  const t = useTranslations('settings.billing.return');
  const router = useRouter();
  const payments = usePayments();
  const [storedId] = useState(() => pendingPayment.get());
  const id = storedId ?? payments.data?.payments[0]?.id ?? null;
  const { query: payment, reads } = usePayment(id);
  const account = useAccountPlan();
  const outcome = returnOutcome(payment.data, reads);
  const noPayment = storedId === null && payments.isSuccess && payments.data.payments.length === 0;
  const settled = outcome !== 'checking';

  const refetchAccount = account.refetch;
  const refetchPayments = payments.refetch;
  useEffect(() => {
    if (!settled) return;
    // The plan and history may have changed with the settlement: read them again.
    void refetchAccount();
    void refetchPayments();
    if (outcome !== 'still_pending') pendingPayment.clear();
  }, [settled, outcome, refetchAccount, refetchPayments]);

  function dismiss() {
    pendingPayment.clear();
    router.replace('/settings/billing');
  }

  let body: ReactNode;
  if (noPayment) body = <Alert tone="info">{t('unknown')}</Alert>;
  else if (payment.isError) {
    body = <QueryError error={payment.error} onRetry={() => void payment.refetch()} />;
  } else if (outcome === 'checking') {
    body = (
      <div aria-busy="true" className="flex flex-col gap-2">
        <Alert tone="info">{t('checking')}</Alert>
      </div>
    );
  } else {
    body = (
      <Alert tone={outcome === 'succeeded' ? 'success' : outcome === 'failed' ? 'danger' : 'info'}>
        {t(outcome)}
      </Alert>
    );
  }

  return (
    <section
      className="flex flex-col gap-3"
      aria-labelledby="billing-return-heading"
      data-billing-return={noPayment ? 'unknown' : outcome}
    >
      <h2 id="billing-return-heading" className="text-lg font-semibold text-text-primary">
        {t('title')}
      </h2>
      {body}
      {settled || noPayment ? (
        <div>
          <Button type="button" variant="outline" size="sm" onClick={dismiss}>
            {t('dismiss')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function planName(account: AccountPlan, locale: string, fallback: string): string {
  const names = account.plan?.names;
  if (!names) return fallback;
  return locale === 'fa' ? names.fa || names.en : names.en || names.fa;
}

function CurrentPlanCard() {
  const t = useTranslations('settings.billing');
  const locale = useLocale();
  const date = useDate();
  const account = useAccountPlan();
  const errorMessage = useErrorMessage();
  const online = useOnline();
  const cancel = useCancelSubscription();
  const resume = useResumeSubscription();
  const portal = useOpenPortal();
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState<'canceled' | 'resumed' | null>(null);

  if (account.isPending) {
    return (
      <div aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  if (account.isError) {
    return <QueryError error={account.error} onRetry={() => void account.refetch()} />;
  }
  const data = account.data;
  const a = data.assignment;
  const actions = subscriptionActions(data, new Date());
  const status = a?.status ?? 'none';

  let period: string | null = null;
  if (a) {
    if ((a.status === 'past_due' || a.status === 'grace') && a.graceEndsAt) {
      period = t('current.graceEnds', { when: date(a.graceEndsAt) });
    } else if (a.endsAt === null) period = t('current.openEnded');
    else if (a.status === 'canceled') period = t('current.endsOn', { when: date(a.endsAt) });
    else if (a.status === 'trial') period = t('current.trialEnds', { when: date(a.endsAt) });
    else if (a.renewal === 'auto') period = t('current.autoRenews', { when: date(a.endsAt) });
    else period = t('current.paidThrough', { when: date(a.endsAt) });
  }

  const busy = cancel.isPending || resume.isPending || portal.isPending;
  const actionError = cancel.error ?? resume.error ?? portal.error;
  const actionReason = refusalReason(actionError);

  function openPortal() {
    portal.mutate(undefined, {
      onSuccess: (session) => {
        const url = safeProviderUrl(session.url);
        if (url) goToProvider(url);
      },
    });
  }

  return (
    <section
      className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-4"
      aria-labelledby="billing-current-heading"
      data-billing-current={status}
    >
      <div className="flex flex-col gap-1">
        <h2 id="billing-current-heading" className="text-lg font-semibold text-text-primary">
          {t('current.title')}
        </h2>
        <p
          className="text-xl font-semibold text-text-primary"
          data-billing-plan={data.plan?.key ?? 'free'}
        >
          {planName(data, locale, t('current.freeName'))}
        </p>
        <p className="text-sm text-text-secondary">
          {t(`status.${status}`)}
          {period ? ` · ${period}` : null}
        </p>
      </div>
      {a?.status === 'past_due' ? <Alert tone="danger">{t('current.pastDueAlert')}</Alert> : null}
      {a?.status === 'grace' ? <Alert tone="danger">{t('current.graceAlert')}</Alert> : null}
      {a?.status === 'suspended' ? <Alert tone="info">{t('current.suspendedAlert')}</Alert> : null}
      {!a ? <p className="text-sm text-text-secondary">{t('current.freeNote')}</p> : null}
      {done ? <Alert tone="success">{t(`actions.${done}`)}</Alert> : null}
      {actionError ? (
        <Alert tone="danger">
          {actionReason ? t(`blocked.${actionReason}`) : errorMessage(actionError)}
        </Alert>
      ) : null}
      {(actions.cancel || actions.resume || actions.portal) && !online ? (
        <Alert tone="info">{t('offline')}</Alert>
      ) : null}
      {confirming && a?.endsAt ? (
        <div
          className="flex flex-col gap-3 rounded-md border border-border-strong p-3"
          role="group"
          aria-labelledby="billing-cancel-confirm"
        >
          <p id="billing-cancel-confirm" className="text-text-primary">
            {t('actions.cancelConfirm', { when: date(a.endsAt) })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="danger"
              disabled={busy || !online}
              onClick={() =>
                cancel.mutate(undefined, {
                  onSuccess: () => {
                    setConfirming(false);
                    setDone('canceled');
                  },
                })
              }
            >
              {t('actions.cancelYes')}
            </Button>
            <Button type="button" variant="outline" onClick={() => setConfirming(false)}>
              {t('actions.cancelNo')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {actions.cancel ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy || !online}
              onClick={() => {
                setDone(null);
                cancel.reset();
                setConfirming(true);
              }}
            >
              {t('actions.cancel')}
            </Button>
          ) : null}
          {actions.resume ? (
            <Button
              type="button"
              disabled={busy || !online}
              onClick={() => {
                setDone(null);
                resume.mutate(undefined, { onSuccess: () => setDone('resumed') });
              }}
            >
              {t('actions.resume')}
            </Button>
          ) : null}
          {actions.portal ? (
            <Button type="button" variant="outline" disabled={busy || !online} onClick={openPortal}>
              {t('actions.portal')}
            </Button>
          ) : null}
        </div>
      )}
      {actions.portal ? (
        <p className="text-sm text-text-secondary">{t('actions.portalHint')}</p>
      ) : null}
    </section>
  );
}

function PlansSection() {
  const t = useTranslations('settings.billing');
  const { status } = useSystemStatus();
  const paymentsOn = isModuleAvailable(status, 'payments');
  return (
    <section className="flex flex-col gap-3" aria-labelledby="billing-plans-heading">
      <h2 id="billing-plans-heading" className="text-lg font-semibold text-text-primary">
        {t('plans.title')}
      </h2>
      {paymentsOn ? <PlanOffers /> : <Alert tone="info">{t('plans.paymentsOff')}</Alert>}
    </section>
  );
}

function PlanOffers() {
  const t = useTranslations('settings.billing');
  const locale = useLocale();
  const money = useMoney();
  const errorMessage = useErrorMessage();
  const online = useOnline();
  const account = useAccountPlan();
  const catalog = usePlanCatalog();
  const options = useCheckoutOptions(true);
  const payments = usePayments();
  const start = useStartCheckout();
  const [picked, setPicked] = useState<PlanCurrency | null>(null);
  const [coupon, setCoupon] = useState('');
  const [couponInvalid, setCouponInvalid] = useState(false);
  const [leaving, setLeaving] = useState(false);

  if (catalog.isPending || options.isPending || account.isPending) {
    return (
      <div aria-busy="true">
        <span className="sr-only">{t('plans.loading')}</span>
        <Skeleton className="h-28 w-full" />
      </div>
    );
  }
  if (catalog.isError) {
    return <QueryError error={catalog.error} onRetry={() => void catalog.refetch()} />;
  }
  if (options.isError) {
    return <QueryError error={options.error} onRetry={() => void options.refetch()} />;
  }
  const plans = paidPlans(catalog.data.plans);
  if (plans.length === 0) {
    return (
      <EmptyState
        icon={<CreditCardIcon />}
        title={t('plans.emptyTitle')}
        description={t('plans.emptyDescription')}
      />
    );
  }
  const open = options.data.currencies;
  const offered = offeredCurrencies(catalog.data.plans);
  const currency =
    picked && offered.includes(picked) ? picked : defaultCurrency(offered, locale, payments.data);
  const blocked: CheckoutRefusalReason | null = account.isSuccess
    ? checkoutBlockedReason(account.data)
    : null;
  const currencyOpen = currency !== null && open.includes(currency);
  const startReason = refusalReason(start.error);

  function buy(choice: Omit<CheckoutChoice, 'couponCode'>) {
    let couponCode: string | undefined;
    if (coupon.trim() !== '') {
      const normalized = normalizeCouponCode(coupon);
      if (!normalized) {
        setCouponInvalid(true);
        return;
      }
      couponCode = normalized;
    }
    setCouponInvalid(false);
    start.mutate(
      { ...choice, ...(couponCode ? { couponCode } : {}) },
      {
        onSuccess: (started) => {
          const url = safeProviderUrl(started.redirectUrl);
          if (!url) return;
          pendingPayment.set(started.paymentId);
          setLeaving(true);
          goToProvider(url);
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-4" data-billing-plans="">
      {open.length === 0 ? <Alert tone="info">{t('plans.paymentsOff')}</Alert> : null}
      {blocked ? <Alert tone="info">{t(`blocked.${blocked}`)}</Alert> : null}
      {!online ? <Alert tone="info">{t('offline')}</Alert> : null}
      {offered.length > 1 && currency ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="billing-currency">{t('plans.currency')}</Label>
          <NativeSelect
            id="billing-currency"
            value={currency}
            onChange={(event) => setPicked(event.target.value as PlanCurrency)}
          >
            {offered.map((c) => (
              <option key={c} value={c}>
                {t(`plans.currencies.${c}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
      ) : null}
      {open.length > 0 && !currencyOpen ? (
        <Alert tone="info">{t('plans.currencyClosed')}</Alert>
      ) : null}
      <ul className="flex flex-col gap-3">
        {currency
          ? plans.map((plan) => (
              <PlanCard
                key={plan.key}
                plan={plan}
                currency={currency}
                money={money}
                disabled={
                  !currencyOpen || blocked !== null || !online || start.isPending || leaving
                }
                autoRenew={options.data.autoRenewal.includes(currency) && coupon.trim() === ''}
                onBuy={(interval) => buy({ planKey: plan.key, interval, currency })}
              />
            ))
          : null}
      </ul>
      {currencyOpen && blocked === null ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="billing-coupon">{t('coupon.label')}</Label>
          <Input
            id="billing-coupon"
            dir="ltr"
            autoComplete="off"
            className="max-w-xs"
            value={coupon}
            maxLength={COUPON_VALIDATION_LIMITS.codeInputMaxLength}
            aria-invalid={couponInvalid ? true : undefined}
            aria-describedby="billing-coupon-hint"
            onChange={(event) => setCoupon(event.target.value)}
          />
          {couponInvalid ? <p className="text-sm text-danger">{t('coupon.invalid')}</p> : null}
          <p id="billing-coupon-hint" className="text-sm text-text-secondary">
            {t('coupon.hint')}
          </p>
        </div>
      ) : null}
      {leaving ? <Alert tone="info">{t('plans.redirecting')}</Alert> : null}
      {start.isError ? (
        <Alert tone="danger">
          {startReason ? t(`blocked.${startReason}`) : errorMessage(start.error)}
        </Alert>
      ) : null}
      <p className="text-sm text-text-secondary">{t('plans.serverNote')}</p>
    </div>
  );
}

function PlanCard({
  plan,
  currency,
  money,
  disabled,
  autoRenew,
  onBuy,
}: {
  plan: CatalogPlan;
  currency: PlanCurrency;
  money: (amountMinor: number, currency: PlanCurrency) => string;
  disabled: boolean;
  autoRenew: boolean;
  onBuy: (interval: 'month' | 'year' | 'lifetime') => void;
}) {
  const t = useTranslations('settings.billing.plans');
  const locale = useLocale();
  const name = locale === 'fa' ? plan.names.fa || plan.names.en : plan.names.en || plan.names.fa;
  const prices = pricesIn(plan, currency);
  return (
    <li
      className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
      data-billing-plan-card={plan.key}
    >
      <h3 className="font-semibold text-text-primary">{name}</h3>
      {prices.length === 0 ? (
        <p className="text-sm text-text-secondary">{t('notInCurrency')}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {prices.map((price) => {
            const amount = money(price.amountMinor, price.currency);
            return (
              <li
                key={price.interval}
                className="flex flex-wrap items-center justify-between gap-2"
                data-billing-price={`${price.currency}:${price.interval}`}
              >
                <span className="text-text-primary">
                  {t(`price.${price.interval}`, { price: amount })}
                  {autoRenew && price.interval !== 'lifetime' ? (
                    <span className="block text-sm text-text-secondary">{t('autoRenews')}</span>
                  ) : null}
                </span>
                <Button
                  type="button"
                  disabled={disabled}
                  aria-label={t('payLabel', {
                    plan: name,
                    price: t(`price.${price.interval}`, { price: amount }),
                  })}
                  onClick={() => onBuy(price.interval)}
                >
                  {t('pay')}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

function HistorySection() {
  const t = useTranslations('settings.billing.history');
  const payments = usePayments();
  return (
    <section className="flex flex-col gap-3" aria-labelledby="billing-history-heading">
      <h2 id="billing-history-heading" className="text-lg font-semibold text-text-primary">
        {t('title')}
      </h2>
      {payments.isPending ? (
        <div aria-busy="true">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-20 w-full" />
        </div>
      ) : payments.isError ? (
        <QueryError error={payments.error} onRetry={() => void payments.refetch()} />
      ) : payments.data.payments.length === 0 ? (
        <EmptyState
          icon={<ReceiptTextIcon />}
          title={t('emptyTitle')}
          description={t('emptyDescription')}
        />
      ) : (
        <ul className="flex flex-col gap-2" data-billing-history="">
          {payments.data.payments.map((payment) => (
            <PaymentRow key={payment.id} payment={payment} />
          ))}
        </ul>
      )}
    </section>
  );
}

function PaymentRow({ payment }: { payment: BillingPaymentView }) {
  const t = useTranslations('settings.billing.history');
  const money = useMoney();
  const date = useDate();
  return (
    <li
      className="flex flex-col gap-1 rounded-lg border border-border bg-surface p-4"
      data-billing-payment={payment.status}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium text-text-primary">
          {money(payment.amountMinor, payment.currency)}
        </span>
        <span className="text-sm text-text-secondary">{t(`status.${payment.status}`)}</span>
      </div>
      <p className="text-sm text-text-secondary">
        {t(`purpose.${payment.purpose}`)} · {date(payment.createdAt)}
        {payment.periodEndsAt && payment.status === 'succeeded'
          ? ` · ${t('paidThrough', { when: date(payment.periodEndsAt) })}`
          : null}
      </p>
      {payment.couponCode ? (
        <p className="text-sm text-text-secondary">
          {t('coupon', {
            code: `\u2068${payment.couponCode}\u2069`,
            amount: money(payment.discountMinor, payment.currency),
          })}
        </p>
      ) : null}
      {payment.refundedMinor > 0 ? (
        <p className="text-sm text-text-secondary">
          {t('refunded', { amount: money(payment.refundedMinor, payment.currency) })}
        </p>
      ) : null}
      <p className="text-xs text-text-secondary">
        {t('reference', { id: `\u2068${payment.id}\u2069` })}
      </p>
    </li>
  );
}
