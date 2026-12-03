import {
  HttpStatus,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  IDEMPOTENT_REPLAYED_HEADER,
  OPERATION_IN_PROGRESS_REASON,
  OPERATION_NOT_SYNCABLE_REASON,
} from '@habit/shared-types';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { catchError, from, mergeMap, of, throwError, type Observable } from 'rxjs';
import { principalOf } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { isIdempotentRoute } from '../../common/idempotency/idempotent.js';
import { readOperationId, requestHash } from './idempotency.js';
import { IdempotencyStore } from './idempotency.store.js';

/** The Express request as far as this file reads it (no `@types/express` dependency). */
type HttpRequest = IncomingMessage & {
  method: string;
  body?: unknown;
  originalUrl?: string;
  route?: { path?: unknown };
};

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The parts of the store the interceptor uses (a fake in unit tests). */
export type IdempotencyStorePort = Pick<IdempotencyStore, 'claim' | 'complete' | 'release'>;

/**
 * Global interceptor of server-side idempotency (backlog P8-03, ADR-0069). Runs after the guards
 * (authenticated, CSRF-checked). On a route marked `@Idempotent()` with an operation id:
 * - first attempt: claims `(user, id)`, runs the handler, stores its status and body;
 * - same id, same request: replays the stored response (`Idempotent-Replayed: true`);
 * - same id, different request: 422 `IDEMPOTENCY_KEY_REUSED`;
 * - same id while the first still runs: 409 `CONFLICT` (`operation_in_progress`) — retry later.
 * A failed handler releases the claim (errors are not stored; a retry runs again). Any other write
 * carrying an operation id is refused with 400 (`operation_not_syncable`); reads ignore it.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly store: IdempotencyStore,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<HttpRequest>();
    const res = context.switchToHttp().getResponse<ServerResponse>();
    const header = readOperationId(req.headers);
    if (header.kind === 'none' || SAFE_METHODS.has(req.method)) return next.handle();
    if (!isIdempotentRoute(this.reflector, context.getHandler())) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'BAD_REQUEST',
        'This request cannot carry an operation id.',
        { reason: OPERATION_NOT_SYNCABLE_REASON },
      );
    }
    if (header.kind === 'invalid') {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_FAILED',
        'Request validation failed.',
        {
          issues: [
            {
              field: 'header.x-operation-id',
              code: 'invalid_format',
              message: 'Invalid operation id',
            },
          ],
        },
      );
    }
    const principal = principalOf(req);
    if (!principal) return next.handle(); // protected routes only; the guard already answered 401
    return handleIdempotent(this.store, {
      userId: principal.userId,
      key: header.key,
      method: req.method,
      route: `${req.method} ${typeof req.route?.path === 'string' ? req.route.path : (req.url ?? '')}`,
      hash: requestHash(req.method, req.originalUrl ?? req.url ?? '', req.body),
      setStatus: (status) => {
        res.statusCode = status;
      },
      setReplayed: () => {
        res.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
      },
      currentStatus: () => res.statusCode,
      next,
    });
  }
}

export interface IdempotentCall {
  userId: string;
  key: string;
  method: string;
  route: string;
  hash: string;
  setStatus(status: number): void;
  setReplayed(): void;
  currentStatus(): number;
  next: CallHandler;
}

/** The interceptor's state machine over a store, independent of Express (unit-tested). */
export async function handleIdempotent(
  store: IdempotencyStorePort,
  call: IdempotentCall,
): Promise<Observable<unknown>> {
  const claim = await store.claim({
    userId: call.userId,
    key: call.key,
    method: call.method,
    route: call.route,
    hash: call.hash,
  });
  switch (claim.kind) {
    case 'replay':
      call.setStatus(claim.status);
      call.setReplayed();
      return of(claim.body ?? undefined);
    case 'mismatch':
      throw new ApiException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'IDEMPOTENCY_KEY_REUSED',
        'The operation id was already used for a different request.',
      );
    case 'in_progress':
      throw new ApiException(
        HttpStatus.CONFLICT,
        'CONFLICT',
        'A request with this operation id is still being processed.',
        { reason: OPERATION_IN_PROGRESS_REASON },
      );
    case 'claimed':
      return call.next.handle().pipe(
        mergeMap((body: unknown) =>
          from(
            store
              .complete(claim.id, call.userId, call.currentStatus(), toJson(body))
              .then(() => body),
          ),
        ),
        catchError((error: unknown) =>
          from(store.release(claim.id, call.userId).catch(() => undefined)).pipe(
            mergeMap(() => throwError(() => error)),
          ),
        ),
      );
  }
}

/** The body as stored: plain JSON (instants as ISO strings), `null` for no body. */
function toJson(body: unknown): unknown {
  return body === undefined ? null : (JSON.parse(JSON.stringify(body)) as unknown);
}
