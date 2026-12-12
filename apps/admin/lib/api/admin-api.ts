import { createAdminApi } from './client';

/**
 * The console's one admin API client. `NEXT_PUBLIC_ADMIN_API_BASE_URL` is public (inlined at build
 * time) and holds no secret; unset means the same origin (`/api/v1`, behind a reverse proxy).
 */
export const ADMIN_API_BASE_URL = process.env.NEXT_PUBLIC_ADMIN_API_BASE_URL ?? '/api/v1';

let unauthenticated: (() => void) | undefined;

/** Registers the reaction to a 401 `UNAUTHENTICATED` (re-check the session → sign-in page). */
export function setUnauthenticatedListener(listener: (() => void) | undefined): void {
  unauthenticated = listener;
}

export const adminApi = createAdminApi({
  baseUrl: ADMIN_API_BASE_URL,
  onUnauthenticated: () => unauthenticated?.(),
});
