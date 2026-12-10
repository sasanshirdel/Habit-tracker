/**
 * An in-memory stand-in for Zarinpal's REST v4 sandbox (backlog P9-05, ADR-0079) — **tests
 * only**. It is a `fetch` implementation: the real adapter builds and sends its real requests,
 * and this answers them like `sandbox.zarinpal.com` documents (request → authority, verify
 * 100 / 101 / -50 / -51 / -54, inquiry IN_BANK / PAID / VERIFIED / FAILED / REVERSED), with the
 * error-body shapes Zarinpal uses. No socket is ever opened, so CI never touches the network.
 *
 * Exported so the API integration tests can stub `globalThis.fetch` with it; nothing in the
 * application imports it.
 */
export type ZarinpalMockStatus = 'IN_BANK' | 'PAID' | 'VERIFIED' | 'FAILED' | 'REVERSED';
export type ZarinpalMockOutcome = 'succeed' | 'decline' | 'pending' | 'cancel';

export interface ZarinpalMockPayment {
  readonly authority: string;
  readonly amount: number;
  readonly currency: string;
  readonly orderId: string | null;
  readonly callbackUrl: string;
  status: ZarinpalMockStatus;
  verifications: number;
}

export interface ZarinpalMockCall {
  readonly url: string;
  readonly path: string;
  readonly body: Record<string, unknown>;
}

export type ZarinpalMockFault = 'network' | 'timeout' | 'http_500' | 'html' | null;

export interface ZarinpalSandboxMock {
  /** Pass as the adapter's `fetch` or stub `globalThis.fetch` with it. */
  readonly fetch: typeof fetch;
  readonly payments: ReadonlyMap<string, ZarinpalMockPayment>;
  readonly calls: readonly ZarinpalMockCall[];
  /** The payer finishes at the bank: paid (not verified yet). */
  pay(authority: string): void;
  /** The payer cancels or the bank declines. */
  fail(authority: string): void;
  reverse(authority: string): void;
  /** Outcome applied right after `request.json` for a given `metadata.order_id`. */
  script(orderId: string, outcome: ZarinpalMockOutcome): void;
  /** Make every following call fail this way (null = healthy). */
  fault(kind: ZarinpalMockFault): void;
  /** Answer the next call to `path` with this Zarinpal code (error body). */
  failNext(path: 'request' | 'verify' | 'inquiry', code: number): void;
  reset(): void;
}

const MERCHANT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOSTS = new Set(['sandbox.zarinpal.com', 'payment.zarinpal.com']);

export function createZarinpalSandboxMock(
  options: { passthrough?: typeof fetch } = {},
): ZarinpalSandboxMock {
  const payments = new Map<string, ZarinpalMockPayment>();
  const calls: ZarinpalMockCall[] = [];
  const scripted = new Map<string, ZarinpalMockOutcome>();
  const nextFailure = new Map<string, number>();
  let fault: ZarinpalMockFault = null;
  let seq = 0;
  // A random per-mock prefix keeps authorities unique across mocks that share one database
  // (integration files run against the same throwaway database).
  const instance = String(Math.floor(Math.random() * 1e12)).padStart(12, '0');

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const ok = (data: Record<string, unknown>) => json(200, { data, errors: [] });
  const error = (code: number, message = 'error') =>
    json(code === -9 ? 422 : 400, { data: [], errors: { code, message, validations: [] } });

  const apply = (payment: ZarinpalMockPayment, outcome: ZarinpalMockOutcome) => {
    if (outcome === 'succeed') payment.status = 'PAID';
    else if (outcome === 'decline' || outcome === 'cancel') payment.status = 'FAILED';
  };

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!HOSTS.has(url.hostname)) {
      if (options.passthrough) return options.passthrough(input, init);
      throw new TypeError(`zarinpal mock: unexpected host ${url.hostname}`);
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    } catch {
      return error(-9, 'Validation error');
    }
    calls.push({ url: url.toString(), path: url.pathname, body });
    if (fault === 'network') throw new TypeError('fetch failed');
    if (fault === 'timeout') {
      const e = new Error('The operation was aborted due to timeout');
      e.name = 'TimeoutError';
      throw e;
    }
    if (fault === 'http_500') return new Response('upstream', { status: 502 });
    if (fault === 'html') return new Response('<html>maintenance</html>', { status: 200 });

    const name = url.pathname.split('/').pop()?.replace('.json', '') ?? '';
    const forced = nextFailure.get(name);
    if (forced !== undefined) {
      nextFailure.delete(name);
      return error(forced);
    }
    if (typeof body.merchant_id !== 'string' || !MERCHANT.test(body.merchant_id)) {
      return error(-9, 'Validation error');
    }

    if (url.pathname === '/pg/v4/payment/request.json') {
      const amount = body.amount;
      if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1) {
        return error(-9, 'Validation error');
      }
      if (typeof body.callback_url !== 'string' || typeof body.description !== 'string') {
        return error(-9, 'Validation error');
      }
      seq += 1;
      const authority = `S${instance}${String(seq).padStart(23, '0')}`;
      const metadata = (body.metadata ?? {}) as { order_id?: unknown };
      const orderId = typeof metadata.order_id === 'string' ? metadata.order_id : null;
      const payment: ZarinpalMockPayment = {
        authority,
        amount,
        currency: typeof body.currency === 'string' ? body.currency : 'IRR',
        orderId,
        callbackUrl: body.callback_url,
        status: 'IN_BANK',
        verifications: 0,
      };
      payments.set(authority, payment);
      const outcome = orderId === null ? undefined : scripted.get(orderId);
      if (outcome) apply(payment, outcome);
      return ok({ code: 100, message: 'Success', authority, fee_type: 'Merchant', fee: 0 });
    }

    const authority = typeof body.authority === 'string' ? body.authority : '';
    const payment = payments.get(authority);
    if (url.pathname === '/pg/v4/payment/verify.json') {
      if (!payment) return error(-54, 'Invalid authority.');
      if (body.amount !== payment.amount) {
        return error(-50, 'Session is not valid, amounts values is not the same.');
      }
      if (payment.status === 'PAID') {
        payment.status = 'VERIFIED';
        payment.verifications += 1;
        return ok({
          code: 100,
          message: 'Verified',
          card_hash: '1EBE3EBEBE35C7EC0F8D6EE4F2F859107A87822CA179BC9528767EA7B5489B69',
          card_pan: '502229******5995',
          ref_id: 201_000 + seq,
          fee_type: 'Merchant',
          fee: 0,
        });
      }
      if (payment.status === 'VERIFIED') {
        payment.verifications += 1;
        return ok({
          code: 101,
          message: 'Verified',
          card_hash: '1EBE3EBEBE35C7EC0F8D6EE4F2F859107A87822CA179BC9528767EA7B5489B69',
          card_pan: '502229******5995',
          ref_id: 201_000 + seq,
          fee_type: 'Merchant',
          fee: 0,
        });
      }
      return error(-51, 'Session is not valid, session is not active paid try.');
    }
    if (url.pathname === '/pg/v4/payment/inquiry.json') {
      if (!payment) {
        return json(400, {
          message: 'Invalid authority',
          errors: { authority: ['Invalid authority.', '-54'] },
        });
      }
      return ok({ status: payment.status, code: 100, message: 'Success' });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const find = (authority: string) => {
    const payment = payments.get(authority);
    if (!payment) throw new Error('zarinpal mock: unknown authority');
    return payment;
  };

  return {
    fetch: mockFetch,
    payments,
    calls,
    pay: (authority) => {
      const p = find(authority);
      if (p.status === 'IN_BANK') p.status = 'PAID';
    },
    fail: (authority) => {
      const p = find(authority);
      if (p.status === 'IN_BANK') p.status = 'FAILED';
    },
    reverse: (authority) => {
      find(authority).status = 'REVERSED';
    },
    script: (orderId, outcome) => void scripted.set(orderId, outcome),
    fault: (kind) => {
      fault = kind;
    },
    failNext: (path, code) => void nextFailure.set(path, code),
    reset: () => {
      payments.clear();
      calls.length = 0;
      scripted.clear();
      nextFailure.clear();
      fault = null;
    },
  };
}
