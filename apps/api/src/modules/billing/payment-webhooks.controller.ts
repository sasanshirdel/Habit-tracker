import type { IncomingMessage } from 'node:http';
import { Controller, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import { Public } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { rawBodyOf } from '../../common/request/raw-body.middleware.js';
import { ApiExclude } from '../../openapi/index.js';
import { PaymentWebhookService, WebhookRejected } from './payment-webhooks.service.js';
import { AvailableDuringMaintenance } from '../../common/system/index.js';

/** Only these headers reach an adapter (lower-cased); cookies and everything else never do. */
const FORWARDED_HEADERS = /^(content-type|[a-z0-9-]*-signature|[a-z0-9-]*-timestamp)$/;

/**
 * `POST /api/v1/billing/webhooks/:provider` (backlog P9-07, ADR-0078 §1) — provider-to-server
 * callbacks. Security review (route-guards allow-list, SECURITY.md "Payment webhooks"):
 * - `@Public()`: no session is looked up, so no session-bound CSRF token applies — the provider's
 *   **signature over the raw body** is the credential. The origin layer still runs and rejects a
 *   browser `Origin`/`Sec-Fetch-Site` from anywhere else (providers send neither).
 * - Rate-limit class `default` (per address); raw body ≤ 64 KiB (413 above).
 * - 404 `NOT_FOUND` unless the provider is configured, enabled and declares `webhooks` — so with
 *   `PAYMENTS_PROVIDER=none` (production today) the route does nothing; Zarinpal (redirect-only)
 *   will answer 404 here too.
 * - Bad signature / replayed timestamp → 401 `UNAUTHENTICATED`, unparseable event → 400
 *   `BAD_REQUEST`; fixed messages, nothing written, nothing echoed. A verified event whose
 *   adapter needs a provider lookup that failed (P9-06: a Stripe refund's invoice) → 503
 *   `SERVICE_UNAVAILABLE`, nothing written — the provider retries.
 * - 200 `{ received: true }` for a processed, ignored, failed (retried later) or duplicate event:
 *   once the signature is verified and the event is stored, the provider must stop resending.
 * - `@ApiExclude()`: machine-to-machine, not part of the client API documentation.
 */
@Public()
@ApiExclude()
@AvailableDuringMaintenance()
@Controller('billing/webhooks')
export class PaymentWebhooksController {
  constructor(private readonly webhooks: PaymentWebhookService) {}

  @Post(':provider')
  @HttpCode(HttpStatus.OK)
  async receive(
    @Param('provider') provider: string,
    @Req() req: IncomingMessage,
  ): Promise<{ received: true }> {
    if (!this.webhooks.webhookGateway(provider)) throw notFound();
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (FORWARDED_HEADERS.test(name) && typeof value === 'string') headers[name] = value;
    }
    try {
      await this.webhooks.receive(provider, rawBodyOf(req) ?? '', headers);
    } catch (error) {
      if (error instanceof WebhookRejected) {
        if (error.reason === 'not_found') throw notFound();
        if (error.reason === 'invalid_payload') {
          throw new ApiException(HttpStatus.BAD_REQUEST, 'BAD_REQUEST', 'Webhook rejected.');
        }
        if (error.reason === 'unavailable') {
          // Verified, but a provider lookup it needs failed (P9-06): nothing stored, the
          // provider retries the delivery.
          throw new ApiException(
            HttpStatus.SERVICE_UNAVAILABLE,
            'SERVICE_UNAVAILABLE',
            'Webhook deferred.',
          );
        }
        throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Webhook rejected.');
      }
      throw error;
    }
    return { received: true };
  }
}

function notFound(): ApiException {
  return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found.');
}
