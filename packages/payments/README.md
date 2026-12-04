# @habit/payments

Server-only, provider-agnostic payment layer (backlog P9-04, ADR-0077). **No vendor SDK, no
network code, no real money:** the only providers are `none` (payments off — the default in every
environment) and `fake` (in-memory, deterministic — accepted only with `NODE_ENV=development` or
`test`). Real adapters (#81 Iranian gateway, #82 international provider) wait for the owner's
choice (ROADMAP #67).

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
