import { REFUND_REASONS } from '@habit/payments';
import {
  contentTextProblems,
  normalizeContentTitle,
  type ContentTextProblem,
} from '@habit/shared-validation';
import { z } from 'zod';

/**
 * The admin refund action (backlog P9-10 part 2 / P10-08 #94 part 3, ADR-0102) under
 * `/api/v1/admin/billing`. Not in the OpenAPI document (ADR-0005). Money is integer minor units
 * in the payment's currency (USD cents; IRR rials); instants are UTC ISO strings.
 */

export const ADMIN_REFUND_REASON_MAX = 200;

const PROBLEM_MESSAGES: Record<ContentTextProblem, string> = {
  markup_not_allowed: 'HTML-like markup is not allowed; write plain text.',
  control_character: 'Control characters are not allowed.',
  bidi_control: 'Bidirectional override characters are not allowed.',
  line_break_not_allowed: 'A reason is a single line.',
};

/**
 * The admin's reason, kept only in the audit record (never sent to the provider): one line of
 * plain text, 3..200 characters after normalisation, with the shared text rules of
 * `@habit/shared-validation` (no HTML-like markup, control or bidi override characters).
 */
export const adminRefundReasonSchema = z
  .string()
  .max(ADMIN_REFUND_REASON_MAX * 2) // stop oversized input before normalising
  .transform((v) => normalizeContentTitle(v))
  .pipe(z.string().min(3).max(ADMIN_REFUND_REASON_MAX))
  .superRefine((value, ctx) => {
    for (const problem of contentTextProblems(value, false)) {
      ctx.addIssue({ code: 'custom', message: PROBLEM_MESSAGES[problem], params: { problem } });
    }
  });

export const adminPaymentIdParamSchema = z.uuid();

/**
 * `POST /admin/billing/payments/:paymentId/refunds` (`payments.refund`, fresh step-up).
 * `amountMinor` omitted = everything still refundable (the server computes it). `reasonCode` is
 * the provider's reason enum (default `requested_by_customer`); `reason` is the admin's text.
 * `requestKey` is a UUID made once per attempt: a retry with the same key answers the same refund.
 */
export const adminRefundCreateBodySchema = z.strictObject({
  amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  reasonCode: z.enum(REFUND_REASONS).default('requested_by_customer'),
  reason: adminRefundReasonSchema,
  requestKey: z.uuid(),
});
export type AdminRefundCreateInput = z.output<typeof adminRefundCreateBodySchema>;

/** `GET /admin/billing/refunds` — the most recent refunds, newest first. */
export const adminRecentRefundsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type AdminRecentRefundsQuery = z.output<typeof adminRecentRefundsQuerySchema>;

/** A refund as the admin sees it: no idempotency key, the requester as an actor string. */
export interface AdminRefundView {
  id: string;
  paymentId: string;
  userId: string;
  provider: string;
  providerRefundRef: string | null;
  amountMinor: number;
  currency: string;
  status: string;
  reasonCode: string | null;
  origin: string;
  requestedBy: string | null;
  failureCode: string | null;
  createdAt: string;
  settledAt: string | null;
}

export interface AdminRefundResult {
  /** False when the request key had already been used (nothing new happened). */
  changed: boolean;
  item: AdminRefundView;
}
