/**
 * System modules, module switches and maintenance mode (backlog P10-12 part 1, ADR-0091).
 *
 * The registry below is the **only** list of switchable product areas: the API rejects any other
 * key, the web app hides a disabled module's navigation and pages, and the admin console lists
 * these entries. One registry, shared by web and api, so the three can never disagree.
 *
 * - **Core** modules (habits, check-ins, reminders, account) are always on and cannot be switched
 *   off (owner direction, ROADMAP decision #81).
 * - **Optional** modules default to on. Disabling one hides its UI and makes its API answer 503
 *   `FEATURE_UNAVAILABLE`; every row of user data is kept, and re-enabling it brings everything
 *   back as it was. Data export and account deletion always include the module's data.
 *
 * Adding a module is backwards compatible (it starts at its default); renaming or removing a key
 * is a breaking change for stored switches and needs a migration.
 */
export const SYSTEM_MODULES = {
  // Core: always on.
  habits: { core: true, defaultEnabled: true },
  check_ins: { core: true, defaultEnabled: true },
  reminders: { core: true, defaultEnabled: true },
  account: { core: true, defaultEnabled: true },
  // Optional: default on.
  goals: { core: false, defaultEnabled: true },
  tasks: { core: false, defaultEnabled: true },
  planner: { core: false, defaultEnabled: true },
  focus: { core: false, defaultEnabled: true },
  journal: { core: false, defaultEnabled: true },
  captures: { core: false, defaultEnabled: true },
  reviews: { core: false, defaultEnabled: true },
  wellbeing: { core: false, defaultEnabled: true },
  // Insights page: insights, recommendations and experiments.
  insights: { core: false, defaultEnabled: true },
  ai_coach: { core: false, defaultEnabled: true },
  payments: { core: false, defaultEnabled: true },
} as const satisfies Record<string, { core: boolean; defaultEnabled: boolean }>;

export type SystemModuleKey = keyof typeof SYSTEM_MODULES;

/** Every module key, in registry order. */
export const SYSTEM_MODULE_KEYS = Object.keys(SYSTEM_MODULES) as SystemModuleKey[];

/** Keys of the optional (switchable) modules. */
export type OptionalSystemModuleKey = {
  [K in SystemModuleKey]: (typeof SYSTEM_MODULES)[K]['core'] extends true ? never : K;
}[SystemModuleKey];

export const OPTIONAL_SYSTEM_MODULE_KEYS = SYSTEM_MODULE_KEYS.filter(
  (key) => !SYSTEM_MODULES[key].core,
) as OptionalSystemModuleKey[];

export function isSystemModuleKey(value: unknown): value is SystemModuleKey {
  return typeof value === 'string' && Object.hasOwn(SYSTEM_MODULES, value);
}

export function isCoreSystemModule(key: SystemModuleKey): boolean {
  return SYSTEM_MODULES[key].core;
}

/** A maintenance notice in both languages (either may be absent; the UI then uses its default). */
export interface MaintenanceMessage {
  en: string | null;
  fa: string | null;
}

/** Maintenance state as customers see it. */
export interface MaintenanceStatus {
  active: boolean;
  /** Set only while active. */
  message: MaintenanceMessage | null;
  /** Suggested wait before retrying (also the `Retry-After` header of 503 `MAINTENANCE`). */
  retryAfterSeconds: number | null;
  /** ISO 8601 instant maintenance started (only while active). */
  since: string | null;
}

/**
 * `GET /api/v1/system/status` — public, never rate-exempt, served during maintenance. Holds only
 * what the web app needs to adapt its UI: no configuration values, no admin data.
 */
export interface SystemStatusResponse {
  maintenance: MaintenanceStatus;
  /** Every registry key → whether it is available right now (core modules are always `true`). */
  modules: Record<SystemModuleKey, boolean>;
}

/** `details` of a 503 `FEATURE_UNAVAILABLE`. */
export interface FeatureUnavailableErrorDetails {
  module: SystemModuleKey;
}

/** `details` of a 503 `MAINTENANCE`. */
export interface MaintenanceErrorDetails {
  message: MaintenanceMessage | null;
  retryAfterSeconds: number | null;
}
