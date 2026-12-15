import { NO_CAPABILITIES } from '../capabilities.js';
import { PaymentError } from '../errors.js';
import type { PaymentAdapter, WebhookVerification } from '../types.js';

/**
 * `PAYMENTS_PROVIDER=none` — the default everywhere, and the only value production accepts until
 * the owner chooses providers (ADR-0077 §6, ROADMAP #67). Every call fails with a non-retryable
 * `PAYMENT_PROVIDER_UNAVAILABLE`; nothing is sent anywhere and the input is not read.
 */
export class NonePaymentAdapter implements PaymentAdapter {
  readonly id = 'none';
  readonly enabled = false;
  readonly capabilities = NO_CAPABILITIES;

  private unavailable<T>(): Promise<T> {
    return Promise.reject(
      new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', {
        provider: this.id,
        retryable: false,
        details: { reason: 'disabled' },
      }),
    );
  }

  createCheckout = () => this.unavailable<never>();
  verifyReturn = () => this.unavailable<never>();
  getPaymentStatus = () => this.unavailable<never>();
  refund = () => this.unavailable<never>();
  retrieveRefund = () => this.unavailable<never>();
  createSubscription = () => this.unavailable<never>();
  cancelSubscription = () => this.unavailable<never>();
  getSubscription = () => this.unavailable<never>();
  createPortalSession = () => this.unavailable<never>();
  parseWebhook = () => this.unavailable<never>();
  verifyWebhook = (): WebhookVerification => ({ ok: false, reason: 'unsupported' });
}
