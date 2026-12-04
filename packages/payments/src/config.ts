import { z } from 'zod';
import { FakePaymentAdapter } from './adapters/fake.js';
import { NonePaymentAdapter } from './adapters/none.js';
import { createPaymentGateway, type PaymentGatewayDeps } from './gateway.js';
import { PAYMENT_CURRENCIES, type PaymentCurrency } from './money.js';
import { MIN_WEBHOOK_SECRET_LENGTH } from './webhook-signature.js';
import type { PaymentAdapter, PaymentGateway } from './types.js';

/**
 * Payments configuration and provider registry (ADR-0077 §6). Server environment only; the web
 * app may not import this package (architecture rule `serverOnly`).
 *
 * - `PAYMENTS_PROVIDER` (`none` | `fake`, default **`none`** everywhere): the provider for every
 *   currency. `none` answers every call with `PAYMENT_PROVIDER_UNAVAILABLE` — how production runs
 *   until the owner chooses providers (ROADMAP #67).
 * - `PAYMENTS_PROVIDER_IRR`, `PAYMENTS_PROVIDER_USD` (optional): per-currency routing override —
 *   the shape the Iranian gateway (P9-05, #81) and the international provider (P9-06, #82) will
 *   use side by side.
 * - `fake` is accepted only with `NODE_ENV=development` or `test`; anything else refuses to boot.
 * - `PAYMENTS_FAKE_WEBHOOK_SECRET` (P9-07, ADR-0078): the fake's webhook signing secret, ≥ 32
 *   chars, **required whenever `fake` is configured** and ignored otherwise. Kept off the
 *   enumerable config (never serialised or logged).
 *
 * Adding a real provider = one adapter + one id in {@link PAYMENT_PROVIDER_IDS} + its factory in
 * {@link PAYMENT_ADAPTERS}, behind the owner decision and a security review.
 */
export const PAYMENT_PROVIDER_IDS = ['none', 'fake'] as const;
export type PaymentProviderId = (typeof PAYMENT_PROVIDER_IDS)[number];

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const providerId = z.preprocess(emptyToUndefined, z.enum(PAYMENT_PROVIDER_IDS).optional());

/** Spread into a process's env schema (`baseEnvSchema` in the API). Never echoes values. */
export const paymentsEnvShape = {
  PAYMENTS_PROVIDER: providerId,
  PAYMENTS_PROVIDER_IRR: providerId,
  PAYMENTS_PROVIDER_USD: providerId,
  PAYMENTS_FAKE_WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
};

export const paymentsEnvSchema = z.object(paymentsEnvShape);
export type PaymentsEnv = z.output<typeof paymentsEnvSchema>;

export interface PaymentsConfig {
  /** The default provider. */
  readonly provider: PaymentProviderId;
  /** Effective provider per currency. */
  readonly routes: Readonly<Record<PaymentCurrency, PaymentProviderId>>;
  /** Whether any route uses a real or fake provider (false = everything `none`). */
  readonly anyEnabled: boolean;
  /** The fake's webhook secret (non-enumerable; set only when `fake` is configured). */
  readonly fakeWebhookSecret?: string;
}

/** Startup configuration error; names settings only, never values. */
export class PaymentsConfigError extends Error {
  override readonly name = 'PaymentsConfigError';
}

const FAKE_ALLOWED_ENVS: ReadonlySet<string> = new Set(['development', 'test']);

export function resolvePaymentsConfig(
  env: PaymentsEnv & { readonly NODE_ENV: string },
): PaymentsConfig {
  const provider: PaymentProviderId = env.PAYMENTS_PROVIDER ?? 'none';
  const routes: Record<PaymentCurrency, PaymentProviderId> = {
    IRR: env.PAYMENTS_PROVIDER_IRR ?? provider,
    USD: env.PAYMENTS_PROVIDER_USD ?? provider,
  };
  const used = new Set<PaymentProviderId>([provider, ...Object.values(routes)]);
  if (used.has('fake') && !FAKE_ALLOWED_ENVS.has(env.NODE_ENV)) {
    throw new PaymentsConfigError(
      'PAYMENTS_PROVIDER=fake is only allowed with NODE_ENV=development or test (use none until a provider is chosen).',
    );
  }
  const config = {
    provider,
    routes: Object.freeze(routes),
    anyEnabled: [...used].some((id) => id !== 'none'),
  };
  if (used.has('fake')) {
    const secret = env.PAYMENTS_FAKE_WEBHOOK_SECRET;
    if (typeof secret !== 'string' || secret.length < MIN_WEBHOOK_SECRET_LENGTH) {
      throw new PaymentsConfigError(
        `PAYMENTS_FAKE_WEBHOOK_SECRET must be set (at least ${MIN_WEBHOOK_SECRET_LENGTH} characters) when PAYMENTS_PROVIDER=fake.`,
      );
    }
    Object.defineProperty(config, 'fakeWebhookSecret', { value: secret, enumerable: false });
  }
  return Object.freeze(config);
}

export type PaymentAdapterFactory = (config: PaymentsConfig) => PaymentAdapter;

/** The provider registry: config id → adapter factory. */
export const PAYMENT_ADAPTERS: Readonly<Record<PaymentProviderId, PaymentAdapterFactory>> =
  Object.freeze({
    none: () => new NonePaymentAdapter(),
    fake: (config) =>
      new FakePaymentAdapter(
        config.fakeWebhookSecret ? { webhookSecrets: [config.fakeWebhookSecret] } : {},
      ),
  });

/** Resolved providers: one guarded gateway per provider id, routed by currency. */
export interface PaymentRegistry {
  readonly config: PaymentsConfig;
  /** The gateway for the default provider. */
  readonly default: PaymentGateway;
  /** The gateway that handles charges in `currency` (per-currency routing). */
  forCurrency(currency: PaymentCurrency): PaymentGateway;
  /** The gateway by provider id — for webhooks and lookups of an existing payment. */
  byProvider(id: string): PaymentGateway | undefined;
}

export function createPaymentRegistry(
  config: PaymentsConfig,
  deps: PaymentGatewayDeps = {},
  adapters: Readonly<Record<string, PaymentAdapterFactory>> = PAYMENT_ADAPTERS,
): PaymentRegistry {
  const gateways = new Map<string, PaymentGateway>();
  const gatewayFor = (id: string): PaymentGateway => {
    const existing = gateways.get(id);
    if (existing) return existing;
    const factory = adapters[id];
    if (!factory)
      throw new PaymentsConfigError('No payment adapter is registered for PAYMENTS_PROVIDER.');
    const gateway = createPaymentGateway(factory(config), deps);
    gateways.set(id, gateway);
    return gateway;
  };
  const byCurrency = new Map<PaymentCurrency, PaymentGateway>(
    PAYMENT_CURRENCIES.map((c) => [c, gatewayFor(config.routes[c])]),
  );
  const fallback = gatewayFor(config.provider);
  return Object.freeze({
    config,
    default: fallback,
    forCurrency: (currency: PaymentCurrency) => byCurrency.get(currency) ?? fallback,
    byProvider: (id: string) => gateways.get(id),
  });
}
