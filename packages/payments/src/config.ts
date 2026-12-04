import { z } from 'zod';
import { FakePaymentAdapter } from './adapters/fake.js';
import { NonePaymentAdapter } from './adapters/none.js';
import {
  ZARINPAL_DEFAULT_TIMEOUT_MS,
  ZARINPAL_MERCHANT_ID_PATTERN,
  ZarinpalPaymentAdapter,
  type ZarinpalMode,
  type ZarinpalWireCurrency,
} from './adapters/zarinpal.js';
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
 * - `zarinpal` (P9-05, ADR-0079; IRR only — route it with `PAYMENTS_PROVIDER_IRR=zarinpal`):
 *   - `PAYMENTS_ZARINPAL_MERCHANT_ID` — the 36-character merchant UUID, **required**, validated,
 *     kept off the enumerable config and never logged (any UUID works in sandbox);
 *   - `PAYMENTS_ZARINPAL_MODE` — `sandbox` (default) or `production`. **Production refuses to
 *     boot unless `PAYMENTS_ZARINPAL_PRODUCTION_APPROVED=true`**, which the owner sets only after
 *     the eligibility checklist (enamad, merchant contract, callback domain — ADR-0079 §6).
 *     Sandbox refuses `NODE_ENV=production` (test payments would grant real entitlements);
 *   - `PAYMENTS_ZARINPAL_CURRENCY` — the currency sent to Zarinpal, `IRR` (default) or `IRT`;
 *   - `PAYMENTS_ZARINPAL_TIMEOUT_MS` — per HTTP call, 1000–30000 (default 10000);
 *   - `PAYMENTS_PROVIDER_USD=zarinpal` is refused (Zarinpal charges IRR only).
 *
 * Adding a real provider = one adapter + one id in {@link PAYMENT_PROVIDER_IDS} + its factory in
 * {@link PAYMENT_ADAPTERS}, behind the owner decision and a security review.
 */
export const PAYMENT_PROVIDER_IDS = ['none', 'fake', 'zarinpal'] as const;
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
  // Zarinpal (P9-05, ADR-0079). The merchant id is a plain string here and validated in
  // `resolvePaymentsConfig`, so no schema error can ever echo it.
  PAYMENTS_ZARINPAL_MERCHANT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  PAYMENTS_ZARINPAL_MODE: z.preprocess(
    emptyToUndefined,
    z.enum(['sandbox', 'production']).optional(),
  ),
  PAYMENTS_ZARINPAL_PRODUCTION_APPROVED: z.preprocess(
    emptyToUndefined,
    z.enum(['true', 'false']).optional(),
  ),
  PAYMENTS_ZARINPAL_CURRENCY: z.preprocess(emptyToUndefined, z.enum(['IRR', 'IRT']).optional()),
  PAYMENTS_ZARINPAL_TIMEOUT_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1_000).max(30_000).optional(),
  ),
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
  /** Zarinpal settings, set only when `zarinpal` is configured (merchant id non-enumerable). */
  readonly zarinpal?: ZarinpalSettings;
}

export interface ZarinpalSettings {
  readonly mode: ZarinpalMode;
  readonly currency: ZarinpalWireCurrency;
  readonly timeoutMs: number;
  /** `PAYMENTS_ZARINPAL_PRODUCTION_APPROVED=true` (always true when `mode` is production). */
  readonly productionApproved: boolean;
  /** Non-enumerable: never serialised or logged. */
  readonly merchantId: string;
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
  if (used.has('zarinpal')) {
    Object.defineProperty(config, 'zarinpal', {
      value: resolveZarinpal(env),
      enumerable: true,
    });
  }
  return Object.freeze(config);
}

/** Zarinpal's startup rules (ADR-0079 §5). Messages name settings only, never values. */
function resolveZarinpal(env: PaymentsEnv & { readonly NODE_ENV: string }): ZarinpalSettings {
  if (env.PAYMENTS_PROVIDER_USD === 'zarinpal') {
    throw new PaymentsConfigError(
      'PAYMENTS_PROVIDER_USD=zarinpal is not allowed: Zarinpal charges in IRR only.',
    );
  }
  const merchantId = env.PAYMENTS_ZARINPAL_MERCHANT_ID;
  if (typeof merchantId !== 'string' || !ZARINPAL_MERCHANT_ID_PATTERN.test(merchantId)) {
    throw new PaymentsConfigError(
      'PAYMENTS_ZARINPAL_MERCHANT_ID must be set to the 36-character merchant UUID when zarinpal is configured.',
    );
  }
  const mode: ZarinpalMode = env.PAYMENTS_ZARINPAL_MODE ?? 'sandbox';
  const productionApproved = env.PAYMENTS_ZARINPAL_PRODUCTION_APPROVED === 'true';
  if (mode === 'production' && !productionApproved) {
    throw new PaymentsConfigError(
      'PAYMENTS_ZARINPAL_MODE=production needs PAYMENTS_ZARINPAL_PRODUCTION_APPROVED=true, which only the owner sets after the eligibility checklist (ADR-0079). Refusing to start.',
    );
  }
  if (mode === 'sandbox' && env.NODE_ENV === 'production') {
    throw new PaymentsConfigError(
      'PAYMENTS_ZARINPAL_MODE=sandbox is not allowed with NODE_ENV=production: sandbox payments would grant real entitlements.',
    );
  }
  const settings = {
    mode,
    currency: env.PAYMENTS_ZARINPAL_CURRENCY ?? 'IRR',
    timeoutMs: env.PAYMENTS_ZARINPAL_TIMEOUT_MS ?? ZARINPAL_DEFAULT_TIMEOUT_MS,
    productionApproved,
  };
  Object.defineProperty(settings, 'merchantId', { value: merchantId, enumerable: false });
  return Object.freeze(settings) as ZarinpalSettings;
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
    zarinpal: (config) => {
      const settings = config.zarinpal;
      if (!settings) throw new PaymentsConfigError('zarinpal is not configured.');
      return new ZarinpalPaymentAdapter({
        merchantId: settings.merchantId,
        mode: settings.mode,
        currency: settings.currency,
        timeoutMs: settings.timeoutMs,
      });
    },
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
