'use client';

import type {
  AccountPlan,
  BillingPaymentList,
  BillingPaymentView,
  BillingPortalSession,
  CheckoutOptions,
  CheckoutStarted,
  PlanCatalog,
  PlanCurrency,
  PlanPriceInterval,
} from '@habit/shared-types';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { RETURN_POLL_MAX, RETURN_POLL_MS } from './state';

/**
 * Data layer of the billing page (backlog P9-08 part 2, ADR-0100) over the existing API
 * (ADR-0074, ADR-0082): your plan, the catalog, what can be paid now, history, one payment,
 * checkout, cancel / resume and the provider portal. Payment actions are online only — never
 * queued offline (ADR-0069); a failed request simply shows its error.
 */
export const billingKey = ['billing'] as const;

export function useAccountPlan() {
  return useQuery({
    queryKey: [...billingKey, 'account-plan'],
    queryFn: ({ signal }) => api.get<AccountPlan>('/account/plan', { signal }),
  });
}

export function usePlanCatalog() {
  return useQuery({
    queryKey: [...billingKey, 'plans'],
    queryFn: ({ signal }) => api.get<PlanCatalog>('/plans', { signal }),
  });
}

/** Only while the `payments` module is on: the route answers 503 `FEATURE_UNAVAILABLE` otherwise. */
export function useCheckoutOptions(enabled: boolean) {
  return useQuery({
    queryKey: [...billingKey, 'checkout-options'],
    queryFn: ({ signal }) => api.get<CheckoutOptions>('/billing/checkout/options', { signal }),
    enabled,
  });
}

export function usePayments() {
  return useQuery({
    queryKey: [...billingKey, 'payments'],
    queryFn: ({ signal }) => api.get<BillingPaymentList>('/billing/payments', { signal }),
  });
}

/**
 * One payment, re-read every few seconds while it is `pending` (≈ 1 minute at most). `reads` is
 * how many answers arrived, so the page can stop saying "checking" after the last one.
 */
export function usePayment(id: string | null) {
  const queryClient = useQueryClient();
  const queryKey = [...billingKey, 'payment', id];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.get<BillingPaymentView>(`/billing/payments/${id}`, { signal }),
    enabled: id !== null,
    refetchInterval: (q) =>
      q.state.data?.status === 'pending' && q.state.dataUpdateCount < RETURN_POLL_MAX
        ? RETURN_POLL_MS
        : false,
  });
  // Read so every answer re-renders the page, even when the payment is unchanged.
  const updatedAt = query.dataUpdatedAt;
  const reads = updatedAt === 0 ? 0 : (queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0);
  return { query, reads };
}

/**
 * The payment the browser left for, kept in this tab only (`sessionStorage`) so the return page
 * knows which payment to ask the API about. A pointer, not a result: its status always comes from
 * the API.
 */
const PENDING_KEY = 'habit.billing.pendingPayment';

export const pendingPayment = {
  get(): string | null {
    try {
      return globalThis.sessionStorage?.getItem(PENDING_KEY) ?? null;
    } catch {
      return null;
    }
  },
  set(id: string): void {
    try {
      globalThis.sessionStorage?.setItem(PENDING_KEY, id);
    } catch {
      // Storage refused (private mode): the return page falls back to the newest payment.
    }
  },
  clear(): void {
    try {
      globalThis.sessionStorage?.removeItem(PENDING_KEY);
    } catch {
      // Nothing to clear.
    }
  },
};

export interface CheckoutChoice {
  planKey: string;
  interval: PlanPriceInterval;
  currency: PlanCurrency;
  couponCode?: string;
}

/** Starts a checkout with a fresh `checkoutKey` per press (no amount is ever sent). */
export function useStartCheckout() {
  return useMutation({
    mutationFn: (choice: CheckoutChoice) =>
      api.post<CheckoutStarted>('/billing/checkout', {
        planKey: choice.planKey,
        interval: choice.interval,
        currency: choice.currency,
        ...(choice.couponCode ? { couponCode: choice.couponCode } : {}),
        checkoutKey: globalThis.crypto.randomUUID(),
      }),
  });
}

function useRefreshBilling() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: billingKey });
}

export function useCancelSubscription() {
  const refresh = useRefreshBilling();
  return useMutation({
    mutationFn: () => api.post<void>('/billing/subscription/cancel'),
    onSuccess: () => refresh(),
  });
}

export function useResumeSubscription() {
  const refresh = useRefreshBilling();
  return useMutation({
    mutationFn: () => api.post<void>('/billing/subscription/resume'),
    onSuccess: () => refresh(),
  });
}

export function useOpenPortal() {
  return useMutation({
    mutationFn: () => api.post<BillingPortalSession>('/billing/portal'),
  });
}
