import { randomBytes } from 'node:crypto';
import { signWebhookPayload } from '../webhook-signature.js';
import type { WebhookRequest } from '../types.js';
import { STRIPE_API_VERSION, STRIPE_SIGNATURE_HEADER } from './stripe.js';

/**
 * An in-memory stand-in for the Stripe REST API in **test mode** (backlog P9-06, ADR-0080) —
 * **tests only**. It is a `fetch` implementation: the real adapter builds and sends its real
 * requests (form-encoded, Bearer key, `Stripe-Version`, `Idempotency-Key`), and this answers the
 * handful of endpoints the adapter uses with Stripe-shaped objects and Stripe-shaped errors
 * (`{ error: { type, code, decline_code, message } }`), including idempotent replays and
 * `idempotency_error` on a reused key. It also builds **Stripe events** from its own state and
 * signs them exactly like Stripe (`Stripe-Signature: t=…,v1=…`). No socket is ever opened, so CI
 * never touches the network.
 *
 * Exported so the API integration tests can stub `globalThis.fetch` with it; nothing in the
 * application imports it. Object ids use letters only (no digit runs that look like card data).
 */
export type StripeMockOutcome = 'succeed' | 'decline' | 'pending' | 'cancel';
export type StripeMockFault = 'network' | 'timeout' | 'http_500' | 'rate_limit' | 'html' | null;

type Json = Record<string, unknown>;

export interface StripeMockCall {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: Json;
  readonly headers: Readonly<Record<string, string>>;
}

export interface StripeMockOptions {
  /** The secret key the mock accepts (Bearer). */
  readonly secretKey: string;
  /** Prices the mock knows: id → (USD cents, interval). */
  readonly prices?: Readonly<
    Record<string, { readonly amount: number; readonly interval: 'month' | 'year' }>
  >;
  /** Clock (ms) for `created`, periods and expiry. */
  readonly now?: () => number;
  /** Requests to other hosts go here (integration tests keep supertest working). */
  readonly passthrough?: typeof fetch;
}

export interface StripeTestMock {
  readonly fetch: typeof fetch;
  readonly calls: readonly StripeMockCall[];
  readonly sessions: ReadonlyMap<string, Json>;
  readonly subscriptions: ReadonlyMap<string, Json>;
  readonly invoices: ReadonlyMap<string, Json>;
  /** Outcome applied right after a session is created for this `client_reference_id`. */
  script(reference: string, outcome: StripeMockOutcome): void;
  /** The payer completes the session (creates customer, subscription and first invoice). */
  complete(sessionId: string): void;
  decline(sessionId: string, declineCode?: string): void;
  expire(sessionId: string): void;
  /** A new billing period: a `subscription_cycle` invoice, paid (or failed) — returns its id. */
  renew(subscriptionId: string, opts?: { fail?: boolean; amount?: number }): string;
  /** Stripe's later retry of a failed invoice succeeds. */
  payInvoice(invoiceId: string): void;
  /** Set or clear `cancel_at_period_end` (as the portal or our cancel call would). */
  setCancelAtPeriodEnd(subscriptionId: string, value: boolean): void;
  /** The subscription ends now (`status: canceled`). */
  endSubscription(subscriptionId: string): void;
  /** A Stripe event for the current state of an object. */
  event(type: string, objectId: string, opts?: StripeMockEventOptions): Json;
  /** A charge (of a session or an invoice payment), fully or partly refunded. */
  refundEvent(ref: string, opts?: { partial?: boolean; created?: number }): Json;
  /** P9-10: refunds created through `POST /v1/refunds` or {@link dashboardRefund}, by id. */
  readonly refunds: ReadonlyMap<string, Json>;
  /** P9-10: the next refunds are created with this status (default `succeeded`). */
  refundCreateStatus(status: 'succeeded' | 'pending' | 'requires_action' | 'failed'): void;
  /** P9-10: a refund made outside our API (the Stripe Dashboard): no `habit_refund_key`. */
  dashboardRefund(ref: string, amount?: number): string;
  /** P9-10: a refund changes state at Stripe (`failure_reason` set when it fails). */
  setRefundStatus(refundId: string, status: 'succeeded' | 'pending' | 'failed' | 'canceled'): void;
  /** P9-10: a `refund.*` event for the refund's current state. */
  refundObjectEvent(
    type: 'refund.created' | 'refund.updated' | 'refund.failed' | 'charge.refund.updated',
    refundId: string,
    opts?: StripeMockEventOptions,
  ): Json;
  /** P9-10: `charge.refunded` for the charge's real state (after refunds made through the mock). */
  chargeRefundedEvent(ref: string, opts?: StripeMockEventOptions): Json;
  /** Signs an event like Stripe does. */
  deliver(
    event: Json | string,
    opts: { secret: string; timestamp?: number; tamper?: boolean },
  ): WebhookRequest;
  fault(kind: StripeMockFault): void;
  /**
   * P9-10 part 2: the next POST whose path starts with `pathPrefix` is carried out at "Stripe"
   * (state changes, the idempotency key is remembered) but its answer is lost on the way back
   * (the caller sees a network error) — a refund created whose id we never learnt.
   */
  loseNextAnswer(pathPrefix: string): void;
  /** Answer the next call whose path starts with `pathPrefix` with this Stripe error. */
  failNext(
    pathPrefix: string,
    error: { status: number; type: string; code?: string; decline_code?: string },
  ): void;
  reset(): void;
}

export interface StripeMockEventOptions {
  readonly previousAttributes?: Json;
  /** Event `created` (unix seconds); default now. */
  readonly created?: number;
  readonly livemode?: boolean;
  readonly id?: string;
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DAY = 86_400;

function letters(n: number): string {
  const bytes = randomBytes(n);
  let out = '';
  for (const b of bytes) out += LETTERS[b % LETTERS.length];
  return out;
}

/** Parses Stripe's form encoding (`a[b][0][c]=v`) into nested objects / arrays. */
export function parseStripeForm(body: string): Json {
  const root: Json = {};
  for (const [rawKey, value] of new URLSearchParams(body)) {
    const parts = rawKey.replace(/\]/g, '').split('[');
    let node: Record<string, unknown> | unknown[] = root;
    parts.forEach((part, index) => {
      const last = index === parts.length - 1;
      const nextIsIndex = !last && /^\d+$/.test(parts[index + 1]!);
      const container = node as Record<string, unknown>;
      if (last) {
        container[part] = value;
        return;
      }
      container[part] ??= nextIsIndex ? [] : {};
      node = container[part] as Record<string, unknown>;
    });
  }
  return root;
}

export function createStripeTestMock(options: StripeMockOptions): StripeTestMock {
  const now = options.now ?? (() => Date.now());
  const nowS = () => Math.floor(now() / 1000);
  const sessions = new Map<string, Json>();
  const intents = new Map<string, Json>();
  const subscriptions = new Map<string, Json>();
  const invoices = new Map<string, Json>();
  const invoicePayments = new Map<string, Json>(); // pi → invoice payment
  const customers = new Set<string>();
  // P9-10: one charge per paid payment intent, and the refunds made on it.
  const charges = new Map<string, Json>(); // pi → charge
  const refunds = new Map<string, Json>(); // re → refund
  let refundStatusOnCreate: 'succeeded' | 'pending' | 'requires_action' | 'failed' = 'succeeded';
  const calls: StripeMockCall[] = [];
  const scripted = new Map<string, StripeMockOutcome>();
  const idempotency = new Map<string, { params: string; status: number; body: unknown }>();
  const lostAnswers: string[] = [];
  const nextFailure: {
    prefix: string;
    error: { status: number; type: string; code?: string; decline_code?: string };
  }[] = [];
  const prices = options.prices ?? {};
  let fault: StripeMockFault = null;

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'request-id': `req_${letters(14)}` },
    });
  const stripeError = (status: number, type: string, code?: string, extra: Json = {}): Response =>
    json(status, {
      error: {
        type,
        ...(code ? { code } : {}),
        message: `mock ${type}${code ? ` ${code}` : ''}`,
        ...extra,
      },
    });
  const missing = (id: string) =>
    stripeError(404, 'invalid_request_error', 'resource_missing', {
      param: 'id',
      message: `No such object: '${id}'`,
    });

  const subscriptionItem = (sub: Json) =>
    ((sub.items as Json).data as Json[])[0] as Json & { current_period_end: number };

  const newInvoice = (
    sub: Json,
    reason: 'subscription_create' | 'subscription_cycle',
    amount: number,
    paid: boolean,
    periodStart: number,
    periodEnd: number,
  ): Json => {
    const id = `in_${letters(24)}`;
    const pi = `pi_${letters(24)}`;
    const invoice: Json = {
      id,
      object: 'invoice',
      billing_reason: reason,
      currency: 'usd',
      customer: sub.customer,
      amount_due: amount,
      amount_paid: paid ? amount : 0,
      amount_remaining: paid ? 0 : amount,
      attempt_count: 1,
      attempted: true,
      status: paid ? 'paid' : 'open',
      created: nowS(),
      livemode: false,
      parent: {
        type: 'subscription_details',
        quote_details: null,
        subscription_details: {
          subscription: sub.id,
          metadata: { ...(sub.metadata as Json) },
        },
      },
      lines: {
        object: 'list',
        data: [
          {
            id: `il_${letters(20)}`,
            object: 'line_item',
            amount,
            currency: 'usd',
            period: { start: periodStart, end: periodEnd },
          },
        ],
      },
    };
    invoices.set(id, invoice);
    invoicePayments.set(pi, {
      id: `inpay_${letters(20)}`,
      object: 'invoice_payment',
      invoice: id,
      amount_paid: paid ? amount : 0,
      currency: 'usd',
      payment: { type: 'payment_intent', payment_intent: pi },
      status: paid ? 'paid' : 'open',
    });
    return invoice;
  };

  const intentOf = (invoiceId: string): string | undefined => {
    for (const [pi, payment] of invoicePayments) if (payment.invoice === invoiceId) return pi;
    return undefined;
  };

  /** The paid payment intent behind a session or an invoice id (or a `pi_` itself). */
  const paidIntentOf = (ref: string): string | undefined => {
    if (ref.startsWith('pi_')) return ref;
    if (ref.startsWith('cs_')) {
      const s = sessions.get(ref);
      const pi = s?.payment_intent as string | undefined;
      if (pi) return pi;
      return typeof s?.invoice === 'string' ? intentOf(s.invoice) : undefined;
    }
    return intentOf(ref);
  };

  /** The charge of a paid intent (created on first use), or undefined when nothing was paid. */
  const chargeOf = (pi: string): Json | undefined => {
    const existing = charges.get(pi);
    if (existing) return existing;
    let amount: number | undefined;
    const intent = intents.get(pi);
    if (intent?.status === 'succeeded') amount = Number(intent.amount);
    const payment = invoicePayments.get(pi);
    if (payment?.status === 'paid') amount = Number(payment.amount_paid);
    if (amount === undefined) return undefined;
    const charge: Json = {
      id: `ch_${letters(24)}`,
      object: 'charge',
      amount,
      amount_captured: amount,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      payment_intent: pi,
      status: 'succeeded',
      livemode: false,
    };
    charges.set(pi, charge);
    return charge;
  };

  /** Moves a charge's refunded total by `delta` (a failed refund gives the money back). */
  const adjustCharge = (charge: Json, delta: number) => {
    charge.amount_refunded = Math.max(0, Number(charge.amount_refunded) + delta);
    charge.refunded = charge.amount_refunded === charge.amount;
  };

  const newRefund = (
    pi: string,
    charge: Json,
    amount: number,
    status: string,
    extra: Json = {},
  ): Json => {
    const refund: Json = {
      id: `re_${letters(24)}`,
      object: 'refund',
      amount,
      currency: 'usd',
      charge: charge.id,
      payment_intent: pi,
      status,
      reason: null,
      failure_reason: status === 'failed' ? 'unknown' : null,
      metadata: {},
      created: nowS(),
      ...extra,
    };
    refunds.set(refund.id as string, refund);
    if (status !== 'failed' && status !== 'canceled') adjustCharge(charge, amount);
    return refund;
  };

  const createRefund = (body: Json): Response => {
    const pi = typeof body.payment_intent === 'string' ? body.payment_intent : '';
    if (!pi) return stripeError(400, 'invalid_request_error', 'parameter_missing');
    const charge = chargeOf(pi);
    if (!charge) return missing(pi);
    const remaining = Number(charge.amount) - Number(charge.amount_refunded);
    if (remaining <= 0) return stripeError(400, 'invalid_request_error', 'charge_already_refunded');
    const amount = body.amount === undefined ? remaining : Number(body.amount);
    if (!Number.isSafeInteger(amount) || amount < 1) {
      return stripeError(400, 'invalid_request_error', 'parameter_invalid_integer', {
        param: 'amount',
      });
    }
    if (amount > remaining) return stripeError(400, 'invalid_request_error', 'amount_too_large');
    if (
      body.reason !== undefined &&
      !['duplicate', 'fraudulent', 'requested_by_customer'].includes(String(body.reason))
    ) {
      return stripeError(400, 'invalid_request_error', 'parameter_invalid_string', {
        param: 'reason',
      });
    }
    const refund = newRefund(pi, charge, amount, refundStatusOnCreate, {
      reason: body.reason ?? null,
      metadata: { ...((body.metadata as Json | undefined) ?? {}) },
    });
    const expand = body.expand as unknown[] | undefined;
    const out: Json = { ...refund };
    if (Array.isArray(expand) && expand.includes('charge')) out.charge = { ...charge };
    return json(200, out);
  };

  const complete = (sessionId: string) => {
    const session = sessions.get(sessionId);
    if (!session) throw new Error('stripe mock: unknown session');
    if (session.status === 'complete') return;
    session.status = 'complete';
    session.payment_status = 'paid';
    const customer = (session.customer as string | null) ?? `cus_${letters(14)}`;
    customers.add(customer);
    session.customer = customer;
    if (session.mode === 'payment') {
      const pi = (session.payment_intent as string | null) ?? `pi_${letters(24)}`;
      session.payment_intent = pi;
      intents.set(pi, {
        id: pi,
        object: 'payment_intent',
        status: 'succeeded',
        amount: session.amount_total,
        currency: 'usd',
        last_payment_error: null,
        metadata: { ...((session.payment_intent_data as Json | undefined)?.metadata as Json) },
      });
      return;
    }
    const priceId = session._price as string;
    const price = prices[priceId]!;
    const start = nowS();
    const end = start + (price.interval === 'month' ? 30 : 365) * DAY;
    const subId = `sub_${letters(24)}`;
    const sub: Json = {
      id: subId,
      object: 'subscription',
      status: 'active',
      customer,
      cancel_at_period_end: false,
      cancel_at: null,
      canceled_at: null,
      ended_at: null,
      currency: 'usd',
      livemode: false,
      metadata: { ...(session._subscriptionMetadata as Json) },
      items: {
        object: 'list',
        data: [
          {
            id: `si_${letters(14)}`,
            object: 'subscription_item',
            price: { id: priceId, unit_amount: price.amount, currency: 'usd' },
            current_period_start: start,
            current_period_end: end,
          },
        ],
      },
    };
    subscriptions.set(subId, sub);
    const invoice = newInvoice(sub, 'subscription_create', price.amount, true, start, end);
    sub.latest_invoice = invoice.id;
    session.subscription = subId;
    session.invoice = invoice.id;
  };

  const decline = (sessionId: string, declineCode = 'generic_decline') => {
    const session = sessions.get(sessionId);
    if (!session) throw new Error('stripe mock: unknown session');
    if (session.status !== 'open') return;
    if (session.mode === 'payment') {
      const pi = (session.payment_intent as string | null) ?? `pi_${letters(24)}`;
      session.payment_intent = pi;
      intents.set(pi, {
        id: pi,
        object: 'payment_intent',
        status: 'requires_payment_method',
        amount: session.amount_total,
        currency: 'usd',
        last_payment_error: {
          type: 'card_error',
          code: 'card_declined',
          decline_code: declineCode,
        },
      });
    }
  };

  const expire = (sessionId: string) => {
    const session = sessions.get(sessionId);
    if (!session) throw new Error('stripe mock: unknown session');
    if (session.status === 'open') session.status = 'expired';
  };

  const publicSession = (session: Json, expandIntent: boolean): Json => {
    const out: Json = {};
    for (const [k, v] of Object.entries(session)) if (!k.startsWith('_')) out[k] = v;
    if (expandIntent && typeof session.payment_intent === 'string') {
      out.payment_intent = intents.get(session.payment_intent) ?? session.payment_intent;
    }
    return out;
  };

  const createSession = (body: Json): Response => {
    const mode = body.mode;
    const items = body.line_items as Json[] | undefined;
    const item = items?.[0];
    if ((mode !== 'payment' && mode !== 'subscription') || !item) {
      return stripeError(400, 'invalid_request_error', 'parameter_missing', { param: 'mode' });
    }
    if (
      typeof body.success_url !== 'string' ||
      !body.success_url.includes('{CHECKOUT_SESSION_ID}')
    ) {
      return stripeError(400, 'invalid_request_error', 'url_invalid', { param: 'success_url' });
    }
    if ('payment_method_types' in body) {
      // Removed in 2026-09-30.endive: a request that still sends it is a bug in the adapter.
      return stripeError(400, 'invalid_request_error', 'parameter_unknown', {
        param: 'payment_method_types',
      });
    }
    let amount: number;
    let priceId: string | null = null;
    if (mode === 'payment') {
      const data = item.price_data as Json | undefined;
      amount = Number(data?.unit_amount);
      if (data?.currency !== 'usd' || !Number.isSafeInteger(amount) || amount < 1) {
        return stripeError(400, 'invalid_request_error', 'parameter_invalid_integer', {
          param: 'line_items[0][price_data][unit_amount]',
        });
      }
    } else {
      priceId = String(item.price);
      const price = prices[priceId];
      if (!price) return missing(priceId);
      amount = price.amount;
    }
    const id = `cs_test_${letters(58)}`;
    const session: Json = {
      id,
      object: 'checkout.session',
      mode,
      status: 'open',
      payment_status: 'unpaid',
      amount_total: amount,
      amount_subtotal: amount,
      currency: 'usd',
      client_reference_id: body.client_reference_id ?? null,
      customer: null,
      invoice: null,
      subscription: null,
      payment_intent: null,
      livemode: false,
      created: nowS(),
      expires_at: nowS() + DAY,
      metadata: { ...((body.metadata as Json | undefined) ?? {}) },
      success_url: body.success_url,
      cancel_url: body.cancel_url ?? null,
      url: `https://checkout.stripe.com/c/pay/${id}`,
      payment_intent_data: body.payment_intent_data,
      _price: priceId,
      _subscriptionMetadata: ((body.subscription_data as Json | undefined)?.metadata as Json) ?? {},
    };
    sessions.set(id, session);
    const outcome =
      typeof body.client_reference_id === 'string'
        ? scripted.get(body.client_reference_id)
        : undefined;
    if (outcome === 'succeed') complete(id);
    else if (outcome === 'decline') decline(id);
    else if (outcome === 'cancel') expire(id);
    return json(200, publicSession(session, false));
  };

  const route = (method: string, path: string, query: Json, body: Json): Response => {
    let m: RegExpExecArray | null;
    if (method === 'POST' && path === '/v1/checkout/sessions') return createSession(body);
    if ((m = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path)) && method === 'GET') {
      const session = sessions.get(m[1]!);
      if (!session) return missing(m[1]!);
      return json(200, publicSession(session, query['expand[]'] === 'payment_intent'));
    }
    if ((m = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(path)) && method === 'POST') {
      const session = sessions.get(m[1]!);
      if (!session) return missing(m[1]!);
      if (session.status !== 'open') {
        return stripeError(400, 'invalid_request_error', 'checkout_session_not_open');
      }
      session.status = 'expired';
      return json(200, publicSession(session, false));
    }
    if ((m = /^\/v1\/prices\/([^/]+)$/.exec(path)) && method === 'GET') {
      const price = prices[m[1]!];
      if (!price) return missing(m[1]!);
      return json(200, {
        id: m[1],
        object: 'price',
        active: true,
        currency: 'usd',
        unit_amount: price.amount,
        type: 'recurring',
        recurring: { interval: price.interval, interval_count: 1 },
      });
    }
    if ((m = /^\/v1\/subscriptions\/([^/]+)$/.exec(path))) {
      const sub = subscriptions.get(m[1]!);
      if (!sub) return missing(m[1]!);
      if (method === 'POST') {
        if (sub.status === 'canceled') {
          return stripeError(400, 'invalid_request_error', 'resource_missing');
        }
        if ('cancel_at_period_end' in body) {
          sub.cancel_at_period_end = body.cancel_at_period_end === 'true';
        }
      }
      return json(200, sub);
    }
    if ((m = /^\/v1\/invoices\/([^/]+)$/.exec(path)) && method === 'GET') {
      const invoice = invoices.get(m[1]!);
      return invoice ? json(200, invoice) : missing(m[1]!);
    }
    if (path === '/v1/invoice_payments' && method === 'GET') {
      const pi = query['payment[payment_intent]'];
      let data: Json[];
      if (typeof query.invoice === 'string') {
        // P9-10: by invoice (and status), as the refund call looks up the paying intent.
        data = [...invoicePayments.values()].filter(
          (p) =>
            p.invoice === query.invoice &&
            (query.status === undefined || p.status === query.status),
        );
      } else {
        const payment = typeof pi === 'string' ? invoicePayments.get(pi) : undefined;
        data = payment ? [payment] : [];
      }
      return json(200, {
        object: 'list',
        url: '/v1/invoice_payments',
        has_more: false,
        data,
      });
    }
    if (path === '/v1/refunds' && method === 'POST') return createRefund(body);
    // P9-10 part 2: one refund by id, and a payment intent's refunds (newest first, paginated).
    if ((m = /^\/v1\/refunds\/([^/]+)$/.exec(path)) && method === 'GET') {
      const refund = refunds.get(m[1]!);
      return refund ? json(200, refund) : missing(m[1]!);
    }
    if (path === '/v1/refunds' && method === 'GET') {
      const all = [...refunds.values()]
        .filter(
          (r) => query.payment_intent === undefined || r.payment_intent === query.payment_intent,
        )
        .reverse();
      const limit = Math.min(100, Math.max(1, Number(query.limit ?? 10)));
      const after =
        typeof query.starting_after === 'string'
          ? all.findIndex((r) => r.id === query.starting_after) + 1
          : 0;
      const data = all.slice(after, after + limit);
      return json(200, {
        object: 'list',
        url: '/v1/refunds',
        has_more: after + limit < all.length,
        data,
      });
    }
    if (path === '/v1/billing_portal/sessions' && method === 'POST') {
      const customer = String(body.customer);
      if (!customers.has(customer)) return missing(customer);
      return json(200, {
        id: `bps_${letters(24)}`,
        object: 'billing_portal.session',
        customer,
        return_url: body.return_url,
        url: `https://billing.stripe.com/p/session/test_${letters(30)}`,
      });
    }
    return stripeError(404, 'invalid_request_error', 'resource_missing', {
      message: 'Unrecognized request URL',
    });
  };

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.hostname !== 'api.stripe.com') {
      if (options.passthrough) return options.passthrough(input, init);
      throw new TypeError(`stripe mock: unexpected host ${url.hostname}`);
    }
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of new Headers(init?.headers)) headers[k.toLowerCase()] = v;
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const body = parseStripeForm(rawBody);
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams) query[k] = v;
    // The record never keeps the Authorization header (no secret in test output).
    const { authorization, ...safeHeaders } = headers;
    calls.push({ method, path: url.pathname, query, body, headers: safeHeaders });

    if (fault === 'network') throw new TypeError('fetch failed');
    if (fault === 'timeout') {
      const e = new Error('The operation was aborted due to timeout');
      e.name = 'TimeoutError';
      throw e;
    }
    if (fault === 'http_500') return stripeError(500, 'api_error');
    if (fault === 'rate_limit') return stripeError(429, 'invalid_request_error', 'rate_limit');
    if (fault === 'html') return new Response('<html>maintenance</html>', { status: 200 });

    if (authorization !== `Bearer ${options.secretKey}`) {
      return stripeError(401, 'authentication_error', undefined, { message: 'Invalid API Key' });
    }
    if (headers['stripe-version'] !== STRIPE_API_VERSION) {
      return stripeError(400, 'invalid_request_error', 'api_version_invalid');
    }
    const forcedAt = nextFailure.findIndex((f) => url.pathname.startsWith(f.prefix));
    if (forcedAt >= 0) {
      const [forced] = nextFailure.splice(forcedAt, 1);
      const { status, type, code, decline_code } = forced!.error;
      return stripeError(status, type, code, decline_code ? { decline_code } : {});
    }
    if (method === 'POST') {
      const key = headers['idempotency-key'];
      if (key === undefined) {
        // The adapter always sends one; the mock insists so a regression shows up in tests.
        return stripeError(400, 'invalid_request_error', 'idempotency_key_missing');
      }
      const params = `${url.pathname}?${rawBody}`;
      const seen = idempotency.get(key);
      if (seen) {
        if (seen.params !== params) {
          return stripeError(400, 'idempotency_error', 'idempotency_key_in_use');
        }
        return json(seen.status, seen.body);
      }
      const response = route(method, url.pathname, query, body);
      const copy = (await response.clone().json()) as unknown;
      idempotency.set(key, { params, status: response.status, body: copy });
      const lostAt = lostAnswers.findIndex((prefix) => url.pathname.startsWith(prefix));
      if (lostAt >= 0) {
        lostAnswers.splice(lostAt, 1);
        throw new TypeError('fetch failed');
      }
      return response;
    }
    return route(method, url.pathname, query, body);
  }) as typeof fetch;

  const wrap = (type: string, object: Json, opts: StripeMockEventOptions = {}): Json => ({
    id: opts.id ?? `evt_${letters(24)}`,
    object: 'event',
    api_version: STRIPE_API_VERSION,
    created: opts.created ?? nowS(),
    livemode: opts.livemode ?? false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type,
    data: {
      object: structuredClone(object),
      ...(opts.previousAttributes ? { previous_attributes: opts.previousAttributes } : {}),
    },
  });

  const event = (type: string, objectId: string, opts: StripeMockEventOptions = {}): Json => {
    let object: Json | undefined;
    if (objectId.startsWith('cs_')) {
      const s = sessions.get(objectId);
      object = s ? publicSession(s, false) : undefined;
    } else if (objectId.startsWith('sub_')) object = subscriptions.get(objectId);
    else if (objectId.startsWith('in_')) object = invoices.get(objectId);
    if (!object) throw new Error('stripe mock: unknown object for event');
    return {
      id: opts.id ?? `evt_${letters(24)}`,
      object: 'event',
      api_version: STRIPE_API_VERSION,
      created: opts.created ?? nowS(),
      livemode: opts.livemode ?? false,
      pending_webhooks: 1,
      request: { id: null, idempotency_key: null },
      type,
      data: {
        object: structuredClone(object),
        ...(opts.previousAttributes ? { previous_attributes: opts.previousAttributes } : {}),
      },
    };
  };

  return {
    fetch: mockFetch,
    calls,
    sessions,
    subscriptions,
    invoices,
    script: (reference, outcome) => void scripted.set(reference, outcome),
    complete,
    decline,
    expire,
    renew: (subscriptionId, opts = {}) => {
      const sub = subscriptions.get(subscriptionId);
      if (!sub) throw new Error('stripe mock: unknown subscription');
      const item = subscriptionItem(sub);
      const price = prices[(item.price as Json).id as string]!;
      const start = item.current_period_end;
      const end = start + (price.interval === 'month' ? 30 : 365) * DAY;
      const invoice = newInvoice(
        sub,
        'subscription_cycle',
        opts.amount ?? price.amount,
        !opts.fail,
        start,
        end,
      );
      if (!opts.fail) {
        item.current_period_start = start;
        item.current_period_end = end;
      } else {
        sub.status = 'past_due';
      }
      sub.latest_invoice = invoice.id;
      return invoice.id as string;
    },
    payInvoice: (invoiceId) => {
      const invoice = invoices.get(invoiceId);
      if (!invoice) throw new Error('stripe mock: unknown invoice');
      invoice.status = 'paid';
      invoice.amount_paid = invoice.amount_due;
      invoice.amount_remaining = 0;
      const pi = intentOf(invoiceId);
      if (pi) {
        const payment = invoicePayments.get(pi)!;
        payment.status = 'paid';
        payment.amount_paid = invoice.amount_due;
      }
      const subId = ((invoice.parent as Json).subscription_details as Json).subscription as string;
      const sub = subscriptions.get(subId);
      if (sub) {
        sub.status = 'active';
        const item = subscriptionItem(sub);
        const line = ((invoice.lines as Json).data as Json[])[0]!;
        item.current_period_end = (line.period as Json).end as number;
      }
    },
    setCancelAtPeriodEnd: (subscriptionId, value) => {
      const sub = subscriptions.get(subscriptionId);
      if (!sub) throw new Error('stripe mock: unknown subscription');
      sub.cancel_at_period_end = value;
    },
    endSubscription: (subscriptionId) => {
      const sub = subscriptions.get(subscriptionId);
      if (!sub) throw new Error('stripe mock: unknown subscription');
      sub.status = 'canceled';
      sub.ended_at = nowS();
      sub.canceled_at = sub.canceled_at ?? nowS();
    },
    event,
    refunds,
    refundCreateStatus: (status) => {
      refundStatusOnCreate = status;
    },
    dashboardRefund: (ref, amount) => {
      const pi = paidIntentOf(ref);
      const charge = pi ? chargeOf(pi) : undefined;
      if (!pi || !charge) throw new Error('stripe mock: nothing to refund');
      const remaining = Number(charge.amount) - Number(charge.amount_refunded);
      return newRefund(pi, charge, amount ?? remaining, 'succeeded').id as string;
    },
    setRefundStatus: (refundId, status) => {
      const refund = refunds.get(refundId);
      if (!refund) throw new Error('stripe mock: unknown refund');
      const charge = charges.get(refund.payment_intent as string)!;
      const counted = (s: unknown) => s !== 'failed' && s !== 'canceled';
      if (counted(refund.status) && !counted(status)) adjustCharge(charge, -Number(refund.amount));
      if (!counted(refund.status) && counted(status)) adjustCharge(charge, Number(refund.amount));
      refund.status = status;
      refund.failure_reason = status === 'failed' ? 'expired_or_canceled_card' : null;
    },
    refundObjectEvent: (type, refundId, opts = {}) => {
      const refund = refunds.get(refundId);
      if (!refund) throw new Error('stripe mock: unknown refund');
      return wrap(type, refund, opts);
    },
    chargeRefundedEvent: (ref, opts = {}) => {
      const pi = paidIntentOf(ref);
      const charge = pi ? charges.get(pi) : undefined;
      if (!charge) throw new Error('stripe mock: no refunded charge');
      return wrap('charge.refunded', charge, opts);
    },
    refundEvent: (ref, opts = {}) => {
      let pi: string | undefined;
      let amount: number;
      if (ref.startsWith('cs_')) {
        const s = sessions.get(ref);
        pi = s?.payment_intent as string | undefined;
        if (!pi && typeof s?.invoice === 'string') pi = intentOf(s.invoice);
        amount = Number(s?.amount_total);
      } else {
        pi = intentOf(ref);
        amount = Number(invoices.get(ref)?.amount_paid);
      }
      if (!pi) throw new Error('stripe mock: nothing to refund');
      const refunded = opts.partial ? Math.floor(amount / 2) : amount;
      return {
        id: `evt_${letters(24)}`,
        object: 'event',
        api_version: STRIPE_API_VERSION,
        created: opts.created ?? nowS(),
        livemode: false,
        type: 'charge.refunded',
        data: {
          object: {
            id: `ch_${letters(24)}`,
            object: 'charge',
            amount,
            amount_captured: amount,
            amount_refunded: refunded,
            refunded: !opts.partial,
            currency: 'usd',
            payment_intent: pi,
            status: 'succeeded',
            livemode: false,
          },
        },
      };
    },
    deliver: (evt, opts) => {
      const rawBody = typeof evt === 'string' ? evt : JSON.stringify(evt);
      const timestamp = opts.timestamp ?? nowS();
      let header = signWebhookPayload({ secret: opts.secret, payload: rawBody, timestamp });
      if (opts.tamper)
        header = header.replace(/v1=([0-9a-f])/, (_, c: string) => `v1=${c === 'a' ? 'b' : 'a'}`);
      return {
        rawBody,
        headers: { [STRIPE_SIGNATURE_HEADER]: header, 'content-type': 'application/json' },
      };
    },
    fault: (kind) => {
      fault = kind;
    },
    failNext: (pathPrefix, error) => void nextFailure.push({ prefix: pathPrefix, error }),
    loseNextAnswer: (pathPrefix) => void lostAnswers.push(pathPrefix),
    reset: () => {
      sessions.clear();
      intents.clear();
      subscriptions.clear();
      invoices.clear();
      invoicePayments.clear();
      customers.clear();
      charges.clear();
      refunds.clear();
      refundStatusOnCreate = 'succeeded';
      calls.length = 0;
      scripted.clear();
      idempotency.clear();
      nextFailure.length = 0;
      lostAnswers.length = 0;
      fault = null;
    },
  };
}
