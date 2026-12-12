import { MutationCache, QueryCache, QueryClient, isServer } from '@tanstack/react-query';
import { isApiError, type ErrorCode } from './errors';

/**
 * TanStack Query defaults (backlog P1-12).
 *
 * - Retries only failures that may pass on their own — no response, timeouts and 5xx-type codes —
 *   at most twice with exponential backoff (1 s, 2 s; capped at 8 s). Client errors (4xx),
 *   `RATE_LIMITED` (retrying makes it worse; the UI shows the wait) and unknown errors are not
 *   retried. Mutations are never retried automatically (not idempotent in general).
 * - `staleTime` 30 s so navigating between pages does not refetch everything; data still
 *   refreshes on window focus and reconnect.
 * - A 503 `MAINTENANCE` or `FEATURE_UNAVAILABLE` from any query or mutation refreshes the system
 *   status at once (P10-12, ADR-0091), so the maintenance screen or a hidden module follows the
 *   API within one request. Neither code is retried.
 */
const SYSTEM_STATUS_QUERY_KEY = ['system', 'status'] as const;

function refreshSystemStatusOn(client: QueryClient, error: unknown): void {
  if (!isApiError(error)) return;
  if (error.code !== 'MAINTENANCE' && error.code !== 'FEATURE_UNAVAILABLE') return;
  void client.invalidateQueries({ queryKey: SYSTEM_STATUS_QUERY_KEY });
}

const RETRYABLE: ReadonlySet<ErrorCode> = new Set([
  'NETWORK_ERROR',
  'TIMEOUT',
  'INTERNAL_ERROR',
  'SERVICE_UNAVAILABLE',
  'QUEUE_UNAVAILABLE',
  'NOT_READY',
]);

export const MAX_QUERY_RETRIES = 2;

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  return failureCount < MAX_QUERY_RETRIES && isApiError(error) && RETRYABLE.has(error.code);
}

export function queryRetryDelay(attemptIndex: number): number {
  return Math.min(1000 * 2 ** attemptIndex, 8000);
}

export function makeQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        // The status read itself answers 200 during maintenance; never loop on it.
        if (query.queryKey[0] === SYSTEM_STATUS_QUERY_KEY[0]) return;
        refreshSystemStatusOn(client, error);
      },
    }),
    mutationCache: new MutationCache({ onError: (error) => refreshSystemStatusOn(client, error) }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: shouldRetryQuery,
        retryDelay: queryRetryDelay,
      },
      mutations: { retry: false },
    },
  });
  return client;
}

let browserQueryClient: QueryClient | undefined;

/**
 * A fresh client per server render (never share cached data between requests/users), one
 * client for the lifetime of the browser tab.
 */
export function getQueryClient(): QueryClient {
  if (isServer) return makeQueryClient();
  browserQueryClient ??= makeQueryClient();
  return browserQueryClient;
}
