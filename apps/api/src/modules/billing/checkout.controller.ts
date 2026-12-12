import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import type {
  BillingPaymentList,
  BillingPaymentView,
  BillingPortalSession,
  CheckoutOptions,
  CheckoutStarted,
} from '@habit/shared-types';
import type { CheckoutStartRequest } from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import {
  ApiDoc,
  ApiTag,
  apiErrorSchema,
  validationFailedErrorSchema,
} from '../../openapi/index.js';
import { RateLimit } from '../../rate-limit/index.js';
import {
  billingPaymentListSchema,
  billingPaymentSchema,
  billingPortalSessionSchema,
  checkoutConflictErrorSchema,
  checkoutOptionsSchema,
  checkoutStartBodySchema,
  checkoutStartedSchema,
  checkoutUnprocessableErrorSchema,
  paymentIdParamSchema,
} from './billing.schemas.js';
import { CheckoutService } from './checkout.service.js';
import { RequiresModule } from '../../common/system/index.js';

const NOTE =
  'Signed in only; unsafe methods need the CSRF token. Payment actions need a connection: they are never queued offline.';

const providerError = {
  description:
    '`PAYMENT_PROVIDER_ERROR`: the provider failed; nothing was charged or changed. Retry later.',
  schema: apiErrorSchema,
};
const unavailableError = {
  description: '`PAYMENT_UNAVAILABLE`: no payment provider is enabled for this currency.',
  schema: apiErrorSchema,
};

/**
 * Checkout and the customer billing portal (backlog P9-08, ADR-0082). Every route is signed in
 * (global `AuthGuard`); none is `@Idempotent()` (payments are online-only, ADR-0069): a retried
 * checkout uses a new `checkoutKey`, and the open-checkout guard prevents a double charge.
 */
@ApiTag('Billing', 'Buy a plan, see your payments and receipts, cancel or resume.')
@Controller('billing')
export class CheckoutController {
  constructor(private readonly checkout: CheckoutService) {}

  @ApiDoc({
    operationId: 'getCheckoutOptions',
    summary: 'What can be paid now',
    description: `The currencies with an enabled payment provider, and those that renew automatically. ${NOTE}`,
    responses: { 200: { description: 'The options.', schema: checkoutOptionsSchema } },
  })
  // P10-12 (ADR-0091): starting a payment is the `payments` module; history, cancel / resume
  // and the provider portal stay available while it is off (a subscriber can always leave).
  @RequiresModule('payments')
  @Get('checkout/options')
  options(): Promise<CheckoutOptions> {
    return this.checkout.options();
  }

  @ApiDoc({
    operationId: 'startCheckout',
    summary: 'Start a checkout',
    description: `Prices the plan on the server (with the coupon reserved, if any), starts the provider's hosted payment and records a pending payment. Send the browser to \`redirectUrl\`; the provider returns it to \`/billing/callback/:provider\`, which verifies the payment server-side and redirects to the billing settings. The browser's return is never trusted. A first purchase activates the plan; while it is active or in grace, the same plan renews it; while past due, it recovers it. ${NOTE} Rate-limit class \`expensive\`.`,
    responses: {
      201: { description: 'Started.', schema: checkoutStartedSchema },
      400: { description: 'Malformed request.', schema: validationFailedErrorSchema },
      409: { description: 'Refused.', schema: checkoutConflictErrorSchema },
      422: {
        description:
          '`COUPON_INVALID` (the coupon cannot be used) or `PRICE_NOT_OFFERED` (that plan, interval or currency is not on sale).',
        schema: checkoutUnprocessableErrorSchema,
      },
      502: providerError,
      503: unavailableError,
    },
  })
  @RateLimit('expensive')
  @HttpCode(HttpStatus.CREATED)
  @RequiresModule('payments')
  @Post('checkout')
  start(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(checkoutStartBodySchema)) body: CheckoutStartRequest,
  ): Promise<CheckoutStarted> {
    return this.checkout.start(user.userId, body);
  }

  @ApiDoc({
    operationId: 'listPayments',
    summary: 'Your billing history',
    description: `Your 50 most recent payments with their status, amount, coupon and the period each bought, newest first. ${NOTE}`,
    responses: { 200: { description: 'Your payments.', schema: billingPaymentListSchema } },
  })
  @Get('payments')
  payments(@CurrentUser() user: RequestPrincipal): Promise<BillingPaymentList> {
    return this.checkout.payments(user.userId);
  }

  @ApiDoc({
    operationId: 'getPayment',
    summary: 'One payment (receipt)',
    description: `One of your payments; poll it after returning from the provider while it is \`pending\`. ${NOTE}`,
    responses: {
      200: { description: 'The payment.', schema: billingPaymentSchema },
      404: { description: 'Not found (or not yours).', schema: apiErrorSchema },
    },
  })
  @Get('payments/:id')
  payment(
    @CurrentUser() user: RequestPrincipal,
    @Param('id', new ZodValidationPipe(paymentIdParamSchema)) id: string,
  ): Promise<BillingPaymentView> {
    return this.checkout.payment(user.userId, id);
  }

  @ApiDoc({
    operationId: 'cancelSubscription',
    summary: 'Cancel at period end',
    description: `Cancels your subscription at the end of the paid period: the plan is kept until then. A provider subscription is canceled at the provider first. ${NOTE} Rate-limit class \`sensitive\`.`,
    responses: {
      204: { description: 'Canceled.' },
      409: { description: '`CONFLICT`: nothing to cancel.', schema: apiErrorSchema },
      502: providerError,
      503: unavailableError,
    },
  })
  @RateLimit('sensitive')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('subscription/cancel')
  async cancel(@CurrentUser() user: RequestPrincipal): Promise<void> {
    await this.checkout.cancel(user.userId);
  }

  @ApiDoc({
    operationId: 'resumeSubscription',
    summary: 'Undo a cancel',
    description: `Resumes a canceled subscription before its period ends (manual renewal; a provider subscription is resumed in the billing portal). ${NOTE} Rate-limit class \`sensitive\`.`,
    responses: {
      204: { description: 'Resumed.' },
      409: {
        description:
          '`CONFLICT`: nothing to resume; `CHECKOUT_NOT_ALLOWED` (`provider_subscription`): use the portal.',
        schema: apiErrorSchema,
      },
    },
  })
  @RateLimit('sensitive')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('subscription/resume')
  async resume(@CurrentUser() user: RequestPrincipal): Promise<void> {
    await this.checkout.resume(user.userId);
  }

  @ApiDoc({
    operationId: 'openBillingPortal',
    summary: 'Open the provider billing portal',
    description: `A short-lived link to the provider-hosted portal (payment method, invoices, resume) for an auto-renewing subscription. ${NOTE} Rate-limit class \`sensitive\`.`,
    responses: {
      200: { description: 'The portal.', schema: billingPortalSessionSchema },
      404: { description: 'No provider portal for your subscription.', schema: apiErrorSchema },
      502: providerError,
      503: unavailableError,
    },
  })
  @RateLimit('sensitive')
  @HttpCode(HttpStatus.OK)
  @Post('portal')
  portal(@CurrentUser() user: RequestPrincipal): Promise<BillingPortalSession> {
    return this.checkout.portal(user.userId);
  }
}
