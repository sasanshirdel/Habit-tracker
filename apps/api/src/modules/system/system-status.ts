import {
  SYSTEM_MODULES,
  SYSTEM_MODULE_KEYS,
  isSystemModuleKey,
  type MaintenanceErrorDetails,
  type MaintenanceMessage,
  type OptionalSystemModuleKey,
  type SystemModuleKey,
  type SystemStatusResponse,
} from '@habit/shared-types';
import { z } from 'zod';

/**
 * Module switches and maintenance state as pure data (backlog P10-12 part 1, ADR-0091): the
 * snapshot the availability guard and the public status endpoint read, how it is built from the
 * stored rows, its cache encoding, and the guard's decision — all unit-tested without Nest.
 */

export interface MaintenanceState {
  readonly enabled: boolean;
  readonly messageEn: string | null;
  readonly messageFa: string | null;
  readonly retryAfterSeconds: number | null;
  readonly startedAt: string | null;
}

export interface SystemSnapshot {
  /** Every registry key → enabled (core modules always `true`). */
  readonly modules: Readonly<Record<SystemModuleKey, boolean>>;
  readonly maintenance: MaintenanceState;
}

export const MAINTENANCE_OFF: MaintenanceState = {
  enabled: false,
  messageEn: null,
  messageFa: null,
  retryAfterSeconds: null,
  startedAt: null,
};

/** The registry defaults: every module at its default, maintenance off. */
export function defaultSnapshot(): SystemSnapshot {
  return buildSnapshot([], MAINTENANCE_OFF);
}

/**
 * The snapshot from stored rows. Rows for core modules or for keys that left the registry are
 * ignored (core modules cannot be switched off, whatever a row says).
 */
export function buildSnapshot(
  flags: readonly { readonly key: string; readonly enabled: boolean }[],
  maintenance: MaintenanceState,
): SystemSnapshot {
  const modules = Object.fromEntries(
    SYSTEM_MODULE_KEYS.map((key) => [key, SYSTEM_MODULES[key].defaultEnabled]),
  ) as Record<SystemModuleKey, boolean>;
  for (const flag of flags) {
    if (isSystemModuleKey(flag.key) && !SYSTEM_MODULES[flag.key].core) {
      modules[flag.key] = flag.enabled;
    }
  }
  return {
    modules,
    maintenance: maintenance.enabled ? maintenance : MAINTENANCE_OFF,
  };
}

const snapshotSchema = z.strictObject({
  v: z.literal(1),
  modules: z.record(z.string(), z.boolean()),
  maintenance: z.strictObject({
    enabled: z.boolean(),
    messageEn: z.string().max(500).nullable(),
    messageFa: z.string().max(500).nullable(),
    retryAfterSeconds: z.number().int().min(60).max(86_400).nullable(),
    startedAt: z.string().max(40).nullable(),
  }),
});

/** Cache encoding (versioned, so a deploy that changes the shape never reads an old value). */
export function encodeSnapshot(snapshot: SystemSnapshot): string {
  return JSON.stringify({ v: 1, modules: snapshot.modules, maintenance: snapshot.maintenance });
}

/** A cached snapshot, or `null` when the value is missing, malformed or of another version. */
export function decodeSnapshot(raw: string | null): SystemSnapshot | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = snapshotSchema.safeParse(parsed);
  if (!result.success) return null;
  const flags = Object.entries(result.data.modules).map(([key, enabled]) => ({ key, enabled }));
  return buildSnapshot(flags, result.data.maintenance);
}

function messageOf(state: MaintenanceState): MaintenanceMessage | null {
  if (state.messageEn === null && state.messageFa === null) return null;
  return { en: state.messageEn, fa: state.messageFa };
}

/** `GET /api/v1/system/status`. */
export function toStatusResponse(snapshot: SystemSnapshot): SystemStatusResponse {
  const m = snapshot.maintenance;
  return {
    maintenance: m.enabled
      ? {
          active: true,
          message: messageOf(m),
          retryAfterSeconds: m.retryAfterSeconds,
          since: m.startedAt,
        }
      : { active: false, message: null, retryAfterSeconds: null, since: null },
    modules: { ...snapshot.modules },
  };
}

/** What the availability guard does with one customer request. */
export type AvailabilityDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'maintenance'; readonly details: MaintenanceErrorDetails }
  | { readonly kind: 'module_off'; readonly module: OptionalSystemModuleKey };

/**
 * The guard's decision. Admin routes never reach this (the guard skips them). Maintenance wins
 * over a switched-off module; an exempt route ignores maintenance but not its module switch.
 */
export function availabilityDecision(
  snapshot: SystemSnapshot,
  route: { readonly module: OptionalSystemModuleKey | null; readonly maintenanceExempt: boolean },
): AvailabilityDecision {
  const m = snapshot.maintenance;
  if (m.enabled && !route.maintenanceExempt) {
    return {
      kind: 'maintenance',
      details: { message: messageOf(m), retryAfterSeconds: m.retryAfterSeconds },
    };
  }
  if (route.module !== null && !snapshot.modules[route.module]) {
    return { kind: 'module_off', module: route.module };
  }
  return { kind: 'allow' };
}
