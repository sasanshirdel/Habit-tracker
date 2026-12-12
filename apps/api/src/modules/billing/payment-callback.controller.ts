import type { IncomingMessage, ServerResponse } from 'node:http';
import { Controller, Get, HttpStatus, Param, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Public } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import type { Env } from '../../config/env.js';
import { ApiExclude } from '../../openapi/index.js';
import { PaymentCallbackService } from './payment-callback.service.js';
import { AvailableDuringMaintenance } from '../../common/system/index.js';

/**
 * `GET /api/v1/billing/callback/:provider` (backlog P9-05, ADR-0079 §3) — the URL a redirect
 * gateway sends the **browser** back to (Zarinpal: `?Authority=…&Status=OK|NOK`; Stripe since P9-06: `?session_id=cs_…`). Security
 * review (route-guards allow-list, SECURITY.md "Payment return callback"):
 * - `@Public()`: the payer may come back on another device or with an expired session, and the
 *   outcome never depends on who asks — it is a server-side verify of a payment we created.
 *   `GET` is a safe method for the origin layer; the only state it can change is applying the
 *   provider's own verified answer to our row (idempotent), so a forged or replayed request
 *   gains nothing.
 * - The query is never trusted (`Status` ignored); a malformed or unknown reference redirects to
 *   `failed` with nothing written.
 * - **404 `NOT_FOUND`** unless the provider is configured, enabled and `redirect_verify` (always
 *   404 with `PAYMENTS_PROVIDER=none`).
 * - Answers **303** to `WEB_APP_URL/settings/billing?payment=succeeded|pending|failed` (the
 *   billing settings, P9-08), `Cache-Control: no-store`, nothing echoed. Rate-limit class `default`.
 * - `@ApiExclude()`: a browser redirect target, not part of the JSON client API.
 */
@Public()
@ApiExclude()
@AvailableDuringMaintenance()
@Controller('billing/callback')
export class PaymentCallbackController {
  private readonly webAppUrl: string;

  constructor(
    private readonly callbacks: PaymentCallbackService,
    config: ConfigService<Env, true>,
  ) {
    this.webAppUrl = config.get('WEB_APP_URL', { infer: true });
  }

  @Get(':provider')
  async callback(
    @Param('provider') provider: string,
    @Req() req: IncomingMessage & { query?: Record<string, unknown> },
    @Res() res: ServerResponse,
  ): Promise<void> {
    if (!this.callbacks.returnGateway(provider)) {
      throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Not found.');
    }
    const ref = this.callbacks.refFrom(provider, req.query ?? {});
    const outcome = ref === null ? 'failed' : await this.callbacks.handleReturn(provider, ref);
    res.writeHead(HttpStatus.SEE_OTHER, {
      Location: `${this.webAppUrl}/settings/billing?payment=${outcome}`,
      'Cache-Control': 'no-store',
    });
    res.end();
  }
}
