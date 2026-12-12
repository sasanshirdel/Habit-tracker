import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import type { CouponQuote } from '@habit/shared-types';
import type { CouponValidateRequest } from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { RateLimit } from '../../rate-limit/index.js';
import {
  couponInvalidErrorSchema,
  couponQuoteSchema,
  couponValidateBodySchema,
} from './billing.schemas.js';
import { CouponService } from './coupon.service.js';
import { RequiresModule } from '../../common/system/index.js';

/**
 * Coupons (backlog P9-09, ADR-0081): checking a code against an offered plan price. Signed in
 * (global `AuthGuard`), CSRF-checked like every unsafe signed-in route, rate-limit class
 * `coupon` (10 per 15 minutes per user, fails closed). Nothing is reserved here: the checkout
 * (P9-08, #84) reserves with the payment's idempotency key.
 */
@ApiTag('Coupons', 'Check a coupon code against a plan price (nothing is reserved).')
@RequiresModule('payments')
@Controller('billing/coupons')
export class CouponsController {
  constructor(private readonly coupons: CouponService) {}

  @ApiDoc({
    operationId: 'validateCoupon',
    summary: 'Check a coupon',
    description:
      'The price of an offered plan price with a coupon: the discount is rounded down to whole Toman (IRR) or cents (USD) and never takes the amount below the provider minimum (10,000 rials / 50 cents). Nothing is reserved; limits are checked again at checkout. Every coupon that cannot be used — unknown, inactive, expired, used up, already used by you, first payments only, not for this plan, interval or currency, or a price not on sale — gets the same 422 `COUPON_INVALID`. Signed in only; CSRF token required; rate-limit class `coupon` (10 per 15 minutes per user).',
    responses: {
      200: { description: 'The discounted price.', schema: couponQuoteSchema },
      400: { description: 'Malformed request.', schema: validationFailedErrorSchema },
      422: { description: 'The coupon cannot be used.', schema: couponInvalidErrorSchema },
    },
  })
  @RateLimit('coupon')
  @HttpCode(HttpStatus.OK)
  @Post('validate')
  validate(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(couponValidateBodySchema)) body: CouponValidateRequest,
  ): Promise<CouponQuote> {
    return this.coupons.quote(user.userId, body.code, {
      planKey: body.planKey,
      interval: body.interval,
      currency: body.currency,
    });
  }
}
