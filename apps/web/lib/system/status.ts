import type {
  MaintenanceStatus,
  OptionalSystemModuleKey,
  SystemModuleKey,
  SystemStatusResponse,
} from '@habit/shared-types';
import { queryOptions } from '@tanstack/react-query';
import { api as defaultApi } from '../api/api';
import type { ApiClient } from '../api/client';

/**
 * Module switches and maintenance mode in the web app (backlog P10-12 part 1, ADR-0091).
 *
 * The API is the authority: a switched-off module answers 503 `FEATURE_UNAVAILABLE` and
 * maintenance answers 503 `MAINTENANCE` whatever the UI shows. The app reads `GET /system/status`
 * to hide a switched-off module's navigation and pages and to show its maintenance screen; any
 * request that meets one of those two answers refreshes the status at once (`query-client.ts`).
 */

export const SYSTEM_STATUS_KEY = ['system', 'status'] as const;

/** How often the status is re-read while the app is open (and on focus / reconnect). */
export const SYSTEM_STATUS_REFRESH_MS = 60_000;

export function systemStatusQuery(client: ApiClient = defaultApi) {
  return queryOptions({
    queryKey: SYSTEM_STATUS_KEY,
    queryFn: ({ signal }) => client.get<SystemStatusResponse>('/system/status', { signal }),
    staleTime: 15_000,
    refetchInterval: SYSTEM_STATUS_REFRESH_MS,
  });
}

/**
 * Whether `module` is available. Unknown status (not loaded yet, or the read failed) counts as
 * available: the UI never hides a module on a guess, and the API refuses anyway when it is off.
 */
export function isModuleAvailable(
  status: SystemStatusResponse | undefined,
  module: SystemModuleKey | null,
): boolean {
  if (module === null || !status) return true;
  return status.modules[module] !== false;
}

/** The maintenance state, or `null` when the service is not in maintenance (or unknown). */
export function activeMaintenance(
  status: SystemStatusResponse | undefined,
): MaintenanceStatus | null {
  return status?.maintenance.active ? status.maintenance : null;
}

/** The notice in the reader's language, falling back to the other one; `null` when none. */
export function maintenanceNotice(
  maintenance: MaintenanceStatus,
  locale: string,
): { text: string; lang: 'en' | 'fa' } | null {
  const message = maintenance.message;
  if (!message) return null;
  const preferred = locale === 'fa' ? 'fa' : 'en';
  const other = preferred === 'fa' ? 'en' : 'fa';
  if (message[preferred]) return { text: message[preferred], lang: preferred };
  if (message[other]) return { text: message[other], lang: other };
  return null;
}

/**
 * The optional module behind each app path (locale-less), by prefix; paths not listed belong to a
 * core module (overview, habits, notifications, settings) and are never hidden.
 */
const PATH_MODULES: readonly (readonly [prefix: string, module: OptionalSystemModuleKey])[] = [
  ['/goals', 'goals'],
  ['/tasks', 'tasks'],
  ['/planner', 'planner'],
  ['/focus', 'focus'],
  ['/journal', 'journal'],
  ['/inbox', 'captures'],
  ['/reviews', 'reviews'],
  ['/wellbeing', 'wellbeing'],
  ['/insights', 'insights'],
  ['/coach', 'ai_coach'],
  ['/settings/ai', 'ai_coach'],
  ['/settings/wellbeing', 'wellbeing'],
];

/** The optional module a locale-less path belongs to, or `null` for core pages. */
export function moduleForPath(pathname: string): OptionalSystemModuleKey | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  for (const [prefix, module] of PATH_MODULES) {
    if (path === prefix || path.startsWith(`${prefix}/`)) return module;
  }
  return null;
}
