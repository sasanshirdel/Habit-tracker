import { SetMetadata } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';

/**
 * Platform side of server-side idempotency (backlog P8-03, ADR-0069). A write marked
 * {@link Idempotent} honours the client's operation id (`X-Operation-Id` / `Idempotency-Key`): the
 * sync module's global interceptor stores its first response per user and operation id and
 * replays it for a retry of the same request. A write **without** the marker refuses an operation
 * id (400), so only the routes the offline queue replays can be replayed — never sign-in, account,
 * billing or admin writes. `test/route-guards.e2e.test.ts` keeps the marked routes in an allow-list.
 */
export const IDEMPOTENT_METADATA = 'habit:idempotent';

export function Idempotent(): MethodDecorator {
  return SetMetadata(IDEMPOTENT_METADATA, true);
}

type Handler = Parameters<Reflector['get']>[1];

/** Whether the handler carries {@link Idempotent}. */
export function isIdempotentRoute(reflector: Reflector, handler: Handler): boolean {
  return reflector.get<boolean | undefined>(IDEMPOTENT_METADATA, handler) === true;
}
