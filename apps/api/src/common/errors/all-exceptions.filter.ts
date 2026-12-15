import {
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { ApiErrorBody, ApiErrorCode } from '@habit/shared-types';
import { REQUEST_ID_HEADER, resolveRequestId } from '../request/request-context.js';
import type { RequestWithId } from '../request/request-id.middleware.js';
import { ApiException, codeForStatus } from './api-exception.js';
import {
  serverErrorEventOf,
  type ServerErrorRecorder,
  type ServerErrorRequest,
} from './server-error-recorder.js';

/** Messages for errors that carry no API-authored message (never echo framework/driver text). */
const GENERIC_MESSAGES: Record<ApiErrorCode, string> = {
  BAD_REQUEST: 'Bad request.',
  VALIDATION_FAILED: 'Request validation failed.',
  INVALID_CURSOR: 'Invalid pagination cursor.',
  MALFORMED_REQUEST_BODY: 'Request body is not valid JSON.',
  UNAUTHENTICATED: 'Authentication required.',
  INVALID_CREDENTIALS: 'Invalid email or password.',
  INVALID_TOKEN: 'The link is invalid, expired or already used.',
  REAUTHENTICATION_FAILED: 'The password does not match this account.',
  FORBIDDEN: 'Not allowed.',
  CSRF_FAILED: 'Request rejected: missing or invalid CSRF protection.',
  EMAIL_NOT_VERIFIED: 'Verify your email address first.',
  NOT_FOUND: 'Not found.',
  METHOD_NOT_ALLOWED: 'Method not allowed.',
  CONFLICT: 'Conflict.',
  HABIT_ARCHIVED: 'This habit is archived; restore it to record progress.',
  DATE_IN_FUTURE: 'The day is after your today (profile time zone).',
  DATE_NOT_TRACKED:
    'The habit is not tracked on that day (before its start, after its end, or without a schedule).',
  SKIP_NOT_ALLOWED: 'Only scheduled, not paused days can be skipped.',
  VERSION_CONFLICT: 'The data changed since it was read.',
  IDEMPOTENCY_KEY_REUSED: 'The operation id was already used for a different request.',
  CATEGORY_NOT_EMPTY: 'The category still holds habits; move or delete them first.',
  CATEGORY_NAME_TAKEN: 'You already have a category with this name.',
  ORDER_MISMATCH: 'The order does not list exactly the current items; read the list again.',
  HABIT_DATES_CONFLICT: 'Recorded days or schedule versions would fall outside the new dates.',
  GOAL_ARCHIVED: 'This goal is archived; restore it to change it.',
  GOAL_NOT_MEASURABLE: 'Progress entries need a goal with a target amount.',
  PROGRESS_ENTRY_REPLACED: 'That progress entry was already corrected or voided.',
  TASK_ARCHIVED: 'This task is archived; restore it to change it.',
  TAG_NAME_TAKEN: 'You already have a tag with this name.',
  SUGGESTION_CONFLICT:
    'Your plan changed and the suggested blocks no longer fit; ask for new suggestions.',
  PAYLOAD_TOO_LARGE: 'Request body too large.',
  UNSUPPORTED_MEDIA_TYPE: 'Unsupported media type or encoding.',
  RATE_LIMITED: 'Too many requests.',
  INTERNAL_ERROR: 'Internal server error.',
  NOT_READY: 'Service not ready.',
  SERVICE_UNAVAILABLE: 'Service unavailable.',
  QUEUE_UNAVAILABLE: 'Background processing is temporarily unavailable.',
  AI_RATE_LIMITED: 'Too many AI requests; wait a moment.',
  AI_QUOTA_EXCEEDED: 'Your AI usage limit for this period is reached.',
  AI_BUDGET_EXHAUSTED: 'AI is paused for now.',
  AI_UNAVAILABLE: 'AI is not available right now.',
  AI_CONTENT_BLOCKED: 'The AI request was refused by the content policy.',
  AI_DISABLED: 'The AI coach is off. Turn it on in settings first.',
  AI_INVALID_OUTPUT: 'The AI answer could not be used. Try again.',
  ENTITLEMENT_REQUIRED: 'Your plan does not include this feature.',
  ENTITLEMENT_LIMIT: 'Your plan limit for this is reached.',
  COUPON_INVALID: 'This coupon cannot be used.',
  CHECKOUT_NOT_ALLOWED: 'This plan cannot be bought now.',
  CHECKOUT_IN_PROGRESS: 'Another payment is still in progress.',
  PRICE_NOT_OFFERED: 'This plan price is not on sale.',
  PAYMENT_UNAVAILABLE: 'Payments are not available right now.',
  PAYMENT_PROVIDER_ERROR: 'The payment provider failed. Nothing was charged.',
  ADMIN_MFA_REQUIRED: 'Complete multi-factor authentication first.',
  ADMIN_MFA_INVALID_CODE: 'The code is not valid.',
  ADMIN_MFA_ALREADY_ENROLLED: 'This second factor is already enrolled.',
  ADMIN_MFA_LAST_FACTOR: 'The last second factor cannot be removed.',
  ADMIN_MFA_ENROLMENT_REQUIRED: 'Enrol a second factor first.',
  ADMIN_ENROLMENT_INVALID_TOKEN: 'The enrolment token is invalid or has expired.',
  ADMIN_PERMISSION_DENIED: 'Your admin role does not allow this action.',
  ADMIN_STEP_UP_REQUIRED: 'Confirm your second factor again to continue.',
  ADMIN_ROLE_ESCALATION: 'You cannot grant or change a role at or above your own.',
  ADMIN_LAST_OWNER: 'The last active Owner cannot be demoted or disabled.',
  ADMIN_EMAIL_IN_USE: 'This address already belongs to an admin.',
  ADMIN_STATE_CONFLICT: 'This admin is not in a state that allows the change.',
  ADMIN_PASSKEY_NOT_ENROLLED: 'No passkey is registered.',
  ADMIN_PASSKEY_REGISTRATION_FAILED: 'The passkey could not be registered.',
  ADMIN_PASSKEY_REQUIRED: 'Use your passkey for this step.',
  FEATURE_UNAVAILABLE: 'This feature is currently unavailable.',
  MAINTENANCE: 'The service is under maintenance.',
  SYSTEM_MODULE_LOCKED: 'Core modules cannot be switched off.',
  ADMIN_PLAN_CHANGE_REFUSED: 'This plan change is not possible for the account now.',
  PLAN_NOT_GRANTABLE: 'This plan cannot be granted.',
  ACCOUNT_SUSPENDED: 'This account is suspended.',
  ADMIN_PLAN_EDIT_REFUSED: 'This plan change is not possible now.',
  ADMIN_COUPON_REFUSED: 'This coupon change is not possible.',
  ADMIN_REFUND_REFUSED: 'This refund is not possible.',
};

/** Errors raised by the JSON body parser (raw-body/body-parser) before routing. */
const BODY_PARSER_ERRORS: Record<string, { status: number; code: ApiErrorCode }> = {
  'entity.parse.failed': { status: 400, code: 'MALFORMED_REQUEST_BODY' },
  'entity.too.large': { status: 413, code: 'PAYLOAD_TOO_LARGE' },
  'encoding.unsupported': { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' },
  'charset.unsupported': { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' },
  'request.aborted': { status: 400, code: 'BAD_REQUEST' },
};

/**
 * 5xx codes the API raises on purpose for a known state (dependency down, instance not ready).
 * They are not bugs, so they are not logged as unexpected errors — a failing readiness probe would
 * otherwise write an error with a stack trace every few seconds (P1-07).
 */
const EXPECTED_SERVER_CODES: ReadonlySet<ApiErrorCode> = new Set([
  'NOT_READY',
  'SERVICE_UNAVAILABLE',
  'QUEUE_UNAVAILABLE',
  'AI_BUDGET_EXHAUSTED',
  'AI_UNAVAILABLE',
  // Operator-chosen states (P10-12, ADR-0091 / ADR-0093): maintenance, a module switched off, a
  // payment gateway switched off or not configured. Every request during maintenance would
  // otherwise log a stack and fill the admin error view.
  'MAINTENANCE',
  'FEATURE_UNAVAILABLE',
  'PAYMENT_UNAVAILABLE',
]);

export interface MappedError {
  status: number;
  error: Omit<ApiErrorBody['error'], 'requestId'>;
  /** Unexpected errors are logged with their stack; expected client errors are not. */
  unexpected: boolean;
  /**
   * `Retry-After` (seconds) for 429/503 errors whose details carry `retryAfterSeconds` (the AI
   * errors, P7-02); the platform rate limiter sets its own header.
   */
  retryAfterSeconds?: number;
}

function retryAfterOf(status: number, details: unknown): number | undefined {
  if (status !== 429 && status !== 503) return undefined;
  if (typeof details !== 'object' || details === null) return undefined;
  const value = (details as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function hasStringProp<K extends string>(value: unknown, key: K): value is Record<K, string> {
  return typeof value === 'object' && value !== null && typeof (value as never)[key] === 'string';
}

/**
 * Maps anything thrown while handling a request to the API error envelope (backlog P1-05).
 * Pure, so every branch is unit-tested. Never returns stack traces, driver messages or input
 * values — only stable codes, API-authored messages and structured details.
 */
export function mapException(exception: unknown): MappedError {
  if (exception instanceof ApiException) {
    const error: MappedError['error'] = { code: exception.code, message: exception.message };
    if (exception.details !== undefined) error.details = exception.details;
    const unexpected = exception.getStatus() >= 500 && !EXPECTED_SERVER_CODES.has(exception.code);
    const mapped: MappedError = { status: exception.getStatus(), error, unexpected };
    const retryAfterSeconds = retryAfterOf(mapped.status, exception.details);
    if (retryAfterSeconds !== undefined) mapped.retryAfterSeconds = retryAfterSeconds;
    return mapped;
  }
  // Domain errors with a known code (e.g. QueueUnavailableError from the queue module).
  if (hasStringProp(exception, 'code') && exception.code === 'QUEUE_UNAVAILABLE') {
    return {
      status: HttpStatus.SERVICE_UNAVAILABLE,
      error: { code: 'QUEUE_UNAVAILABLE', message: GENERIC_MESSAGES.QUEUE_UNAVAILABLE },
      unexpected: false,
    };
  }
  // Body-parser errors arrive raw or wrapped by Nest's Express adapter (as `cause`).
  const parserError = hasStringProp(exception, 'type')
    ? exception
    : exception instanceof HttpException && hasStringProp(exception.cause, 'type')
      ? exception.cause
      : undefined;
  if (parserError && parserError.type in BODY_PARSER_ERRORS) {
    const known = BODY_PARSER_ERRORS[parserError.type] as { status: number; code: ApiErrorCode };
    return {
      status: known.status,
      error: { code: known.code, message: GENERIC_MESSAGES[known.code] },
      unexpected: false,
    };
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const code = codeForStatus(status);
    return { status, error: { code, message: GENERIC_MESSAGES[code] }, unexpected: status >= 500 };
  }
  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    error: { code: 'INTERNAL_ERROR', message: GENERIC_MESSAGES.INTERNAL_ERROR },
    unexpected: true,
  };
}

/**
 * Global exception filter: every failing request answers with
 * `{ error: { code, message, details?, requestId } }` and the `x-request-id` header.
 * Unexpected errors are logged server-side as one structured line with the request id, the error
 * code and the error's name/code/stack frames — its message only in development, because
 * messages can echo input or driver details (P1-07). The response never contains internals.
 * When the app provides a {@link ServerErrorRecorder} (the system module does), each unexpected
 * 5xx is also handed to it as identifiers only — route template, codes, error class, request id —
 * for the admin error view (P10-12 part 2, ADR-0093); recording never affects the response.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('HttpError');

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    private readonly recorder?: ServerErrorRecorder,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<RequestWithId>();
    const res: unknown = http.getResponse();
    const { httpAdapter } = this.adapterHost;

    let requestId = req.requestId;
    if (!requestId) {
      requestId = resolveRequestId(undefined);
      req.requestId = requestId;
    }
    const mapped = mapException(exception);
    if (mapped.unexpected) {
      this.logger.error({
        msg: 'request failed with an unexpected error',
        // Ambient request context wins; this covers errors raised before the context existed.
        requestId,
        code: mapped.error.code,
        status: mapped.status,
        err: exception instanceof Error ? exception : { type: typeof exception },
      });
      this.record(exception, req, mapped, requestId);
    }
    if (httpAdapter.isHeadersSent(res)) return;
    const body: ApiErrorBody = { error: { ...mapped.error, requestId } };
    httpAdapter.setHeader(res, REQUEST_ID_HEADER, requestId);
    if (mapped.retryAfterSeconds !== undefined) {
      httpAdapter.setHeader(res, 'Retry-After', String(mapped.retryAfterSeconds));
    }
    httpAdapter.reply(res, body, mapped.status);
  }

  private record(exception: unknown, req: unknown, mapped: MappedError, requestId: string): void {
    if (!this.recorder) return;
    try {
      const event = serverErrorEventOf(
        exception,
        req as ServerErrorRequest,
        { status: mapped.status, code: mapped.error.code },
        requestId,
      );
      if (event) this.recorder.record(event);
    } catch {
      // Recording is best-effort: it must never change the error response.
    }
  }
}
