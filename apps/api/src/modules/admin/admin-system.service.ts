import { HttpStatus, Injectable } from '@nestjs/common';
import { SYSTEM_MODULES, SYSTEM_MODULE_KEYS, isSystemModuleKey } from '@habit/shared-types';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { SystemStatusService } from '../system/index.js';
import type { AdminAuditPayload } from './admin-audit.js';
import { AdminAuditService } from './admin-audit.service.js';
import type {
  AdminMaintenanceInput,
  AdminMaintenanceResponse,
  AdminSystemModuleResponse,
} from './admin-system.schemas.js';

type Tx = Prisma.TransactionClient;

/** Serialises every system-settings write (one advisory lock, transaction-scoped). */
const SYSTEM_SETTINGS_LOCK_NAME = 'habit:system-settings';

export interface SystemActor {
  readonly adminId: string;
  readonly sessionId: string;
  readonly role: string;
}

type MaintenanceRow = {
  enabled: boolean;
  messageEn: string | null;
  messageFa: string | null;
  retryAfterSeconds: number | null;
  startedAt: Date | null;
  updatedAt: Date;
};

/**
 * Writes of module switches and maintenance mode (backlog P10-12 part 1, ADR-0091). The
 * controller has already checked the permission and a fresh step-up; this service applies the
 * change and its audit record (`before` / `after`) in **one** transaction under one advisory lock,
 * then drops the cached system status so every API instance sees the change on its next request.
 *
 * - Core modules cannot be switched: 409 `SYSTEM_MODULE_LOCKED` (the attempt is audited as
 *   `refused`). Unknown keys never reach here (400 at the edge).
 * - Switching a module off only stores the switch: no row of the module's own tables changes.
 */
@Injectable()
export class AdminSystemService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AdminAuditService,
    private readonly status: SystemStatusService,
  ) {}

  async modules(): Promise<AdminSystemModuleResponse[]> {
    const rows = await this.prisma.featureFlag.findMany();
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return SYSTEM_MODULE_KEYS.map((key) => {
      const entry = SYSTEM_MODULES[key];
      const row = entry.core ? undefined : byKey.get(key);
      return {
        key,
        core: entry.core,
        enabled: entry.core ? true : (row?.enabled ?? entry.defaultEnabled),
        defaultEnabled: entry.defaultEnabled,
        updatedAt: row ? row.updatedAt.toISOString() : null,
      };
    });
  }

  async setModule(
    actor: SystemActor,
    key: string,
    enabled: boolean,
  ): Promise<AdminSystemModuleResponse> {
    if (!isSystemModuleKey(key)) {
      throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Unknown module.');
    }
    const entry = SYSTEM_MODULES[key];
    if (entry.core) {
      await this.auditLog.recordBestEffort({
        action: 'admin.system.module_changed',
        outcome: 'refused',
        actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
        target: { type: 'system_module', id: key },
        details: { reason: 'core_module', requested: enabled, actorRole: actor.role },
      });
      throw new ApiException(
        HttpStatus.CONFLICT,
        'SYSTEM_MODULE_LOCKED',
        'Core modules cannot be switched off.',
      );
    }
    const row = await this.locked(async (tx) => {
      const existing = await tx.featureFlag.findUnique({ where: { key } });
      const before = existing?.enabled ?? entry.defaultEnabled;
      const saved = await tx.featureFlag.upsert({
        where: { key },
        create: { key, enabled },
        update: { enabled },
      });
      await this.audit(
        tx,
        'admin.system.module_changed',
        actor,
        key,
        { changed: before !== enabled },
        { enabled: before, stored: existing !== null },
        { enabled, stored: true },
      );
      return saved;
    });
    await this.status.invalidate();
    return {
      key,
      core: false,
      enabled: row.enabled,
      defaultEnabled: entry.defaultEnabled,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async maintenance(): Promise<AdminMaintenanceResponse> {
    return toMaintenanceResponse(
      await this.prisma.systemMaintenance.findUniqueOrThrow({ where: { id: 1 } }),
    );
  }

  async setMaintenance(
    actor: SystemActor,
    input: AdminMaintenanceInput,
  ): Promise<AdminMaintenanceResponse> {
    const row = await this.locked(async (tx) => {
      const current = await tx.systemMaintenance.findUniqueOrThrow({ where: { id: 1 } });
      const next = input.enabled
        ? {
            enabled: true,
            messageEn: input.message?.en ?? null,
            messageFa: input.message?.fa ?? null,
            retryAfterSeconds: input.retryAfterSeconds ?? null,
            // A change while maintenance is on keeps its start.
            startedAt: current.enabled && current.startedAt ? current.startedAt : new Date(),
          }
        : {
            enabled: false,
            messageEn: null,
            messageFa: null,
            retryAfterSeconds: null,
            startedAt: null,
          };
      const saved = await tx.systemMaintenance.update({ where: { id: 1 }, data: next });
      await this.audit(
        tx,
        'admin.system.maintenance_changed',
        actor,
        'maintenance',
        { changed: current.enabled !== saved.enabled },
        maintenanceAudit(current),
        maintenanceAudit(saved),
      );
      return saved;
    });
    await this.status.invalidate();
    return toMaintenanceResponse(row);
  }

  private locked<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${SYSTEM_SETTINGS_LOCK_NAME}, 0))`;
      return work(tx);
    });
  }

  private audit(
    tx: Tx,
    action: 'admin.system.module_changed' | 'admin.system.maintenance_changed',
    actor: SystemActor,
    targetId: string,
    details: AdminAuditPayload,
    before: AdminAuditPayload,
    after: AdminAuditPayload,
  ): Promise<void> {
    return this.auditLog.record(
      {
        action,
        outcome: 'success',
        actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
        target: {
          type: action === 'admin.system.module_changed' ? 'system_module' : 'system_maintenance',
          id: targetId,
        },
        details: { ...details, actorRole: actor.role },
        before,
        after,
      },
      tx,
    );
  }
}

/** Audit state of maintenance: whether it is on, whether notices are set, the retry hint. */
function maintenanceAudit(row: MaintenanceRow): AdminAuditPayload {
  return {
    enabled: row.enabled,
    messageEn: row.messageEn,
    messageFa: row.messageFa,
    retryAfterSeconds: row.retryAfterSeconds,
  };
}

function toMaintenanceResponse(row: MaintenanceRow): AdminMaintenanceResponse {
  return {
    enabled: row.enabled,
    message: { en: row.messageEn, fa: row.messageFa },
    retryAfterSeconds: row.retryAfterSeconds,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}
