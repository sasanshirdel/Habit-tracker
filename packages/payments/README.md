# @habit/payments

Server-only, provider-agnostic payment layer (backlog P9-04, ADR-0077). **No vendor SDK.**
Providers: `none` (payments off — the default in every environment), `fake` (in-memory,
deterministic — accepted only with `NODE_ENV=development` or `test`) and, since P9-05 (ADR-0079),
`zarinpal` (Zarinpal REST v4 over the built-in `fetch`; IRR only; sandbox by default, production
only with `PAYMENTS_ZARINPAL_PRODUCTION_APPROVED=true` set by the owner) and, since P9-06
(ADR-0080), `stripe` (Stripe REST over the built-in `fetch`, pinned `Stripe-Version:
2026-11-18.endive`; USD only; Checkout Sessions in payment and subscription mode, subscription
retrieve / cancel at period end, Customer Portal sessions, signed webhooks; test mode by default,
live only with `PAYMENTS_STRIPE_PRODUCTION_APPROVED=true` set by the owner after the eligibility
checklist).

Tests never touch the network: `createZarinpalSandboxMock()` and `createStripeTestMock()` are
`fetch` stand-ins that answer the adapters' real requests like Zarinpal's sandbox and Stripe's
test mode (the Stripe mock also builds and signs Stripe-shaped events) — tests only.

Subscription providers (Stripe) return extra context on webhook events (`subscriptionRef`,
`customerRef`, `paymentKey`, `relatedRefs`, `periodEnd`); the API's webhook service uses it to tie
renewals and subscription events to the user (ADR-0080 §5). Every adapter also has
`getSubscription` (needs `recurring`) and `createPortalSession` (needs `customer_portal`).

Only `@habit/api` and `@habit/worker` may depend on this package (architecture rule `serverOnly`).
Adapter classes are not exported: business code uses a `PaymentGateway` from the registry.

```ts
import {
  createPaymentRegistry,
  money,
  paymentsEnvSchema,
  resolvePaymentsConfig,
} from '@habit/payments';

const config = resolvePaymentsConfig({ ...paymentsEnvSchema.parse(process.env), NODE_ENV: 'test' });
const gateway = createPaymentRegistry(config).forCurrency('IRR');

if (gateway.supports('recurring')) {
  // offer auto-renew; otherwise renewal stays manual (ADR-0076)
}
const session = await gateway.createCheckout({
  idempotencyKey: 'chk-user1-price3-0001',
  amount: money(1_990_000, 'IRR'),
  purpose: 'initial',
  reference: 'opaque-subject-ref',
  returnUrl: 'https://app.example/billing/return',
});
// …browser returns… — the outcome comes from the server-side verify, never from the query string:
const result = await gateway.verifyReturn({
  idempotencyKey: 'vfy-user1-price3-0001',
  providerRef: session.providerRef,
  expectedAmount: session.amount,
});
```

A new adapter must pass the conformance kit:

```ts
for (const c of paymentAdapterConformance(harness)) it(c.name, c.run);
```

Consumed through `dist/` — run `pnpm build:packages` first.
