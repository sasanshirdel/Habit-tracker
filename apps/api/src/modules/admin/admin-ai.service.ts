import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { AI_USAGE_STATUSES, AiPromptError, type AiConfig, type AiUsagePolicy } from '@habit/ai';
import { ApiException } from '../../common/errors/api-exception.js';
import { validationFailed } from '../../common/validation/zod-validation.pipe.js';
import { PrismaService } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  AI_CONFIG,
  AI_USAGE_POLICY,
  AiGateway,
  AiPromptService,
  overridesOf,
  type AiRuntimeOverrides,
} from '../ai/index.js';
import { SystemStatusService } from '../system/index.js';
import type { AdminAuditAction, AdminAuditPayload } from './admin-audit.js';
import { AdminAuditService } from './admin-audit.service.js';
import {
  countsBy,
  dailyCounts,
  emptyCounts,
  addGroup,
  errorCounts,
  modelRefusal,
  overridesAudit,
  overridesFromInput,
  sameOverrides,
  usageWindow,
  type AiLedgerGroup,
} from './admin-ai.policy.js';
import type {
  AdminAiConfigInput,
  AdminAiConfigResponse,
  AdminAiConfigView,
  AdminAiPlanQuotaView,
  AdminAiPromptActivateInput,
  AdminAiPromptActivateResponse,
  AdminAiPromptView,
  AdminAiUsageView,
  AdminAiUserUsageView,
} from './admin-ai.schemas.js';

type Tx = Prisma.TransactionClient;

/** Serialises every AI-settings write (one advisory lock, transaction-scoped). */
const AI_SETTINGS_LOCK_NAME = 'habit:ai-settings';

export interface AiActor {
  readonly adminId: string;
  readonly sessionId: string;
  readonly role: string;
  /** The actor's role holds `users.read` (needed for per-account usage). */
  readonly canReadUsers: boolean;
}

type GroupRow = {
  day: Date;
  provider: string;
  model: string | null;
  feature: string;
  status: string;
  error_code: string | null;
  currency: string;
  n: bigint;
  input_tokens: bigint | null;
  output_tokens: bigint | null;
  total_tokens: bigint | null;
  cost_micros: bigint | null;
};

/**
 * The AI management console (backlog P10-09 part 1, ADR-0096). The controller has checked the
 * permission (`ai.read` / `ai.config.write`) and, for writes, a fresh step-up.
 *
 * - **Configuration** — the environment's provider, model options and limits with the admin's
 *   runtime overrides (`ai_runtime_settings`); `AiGateway` reads them on every call, so a change
 *   applies to the next AI call in every process. A write stores the whole override set and its
 *   audit record (before / after, reason, `attemptId`) in **one** transaction under one advisory
 *   lock; a retry with the same `requestKey` answers `changed: false` with no second record.
 *   Keys are never read back: only "configured yes / no".
 * - **Usage** — aggregates of the metadata-only ledger (`ai_usage_events`): counts, tokens, cost
 *   per currency, error codes, per UTC day / model / feature. **No conversation content** is
 *   read: no query touches `ai_conversations`, `ai_messages`, `ai_plan_drafts` or
 *   `ai_tool_actions`. One account's usage is looked up **by id only**, needs `users.read` as
 *   well, and is audited `admin.ai.user_usage_viewed` before the answer leaves (fail closed).
 * - **Prompts** — the stored prompt versions (metadata, never the template text) and activation of
 *   an existing version (rollback), audited in the same transaction.
 */
@Injectable()
export class AdminAiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AdminAuditService,
    private readonly gateway: AiGateway,
    private readonly prompts: AiPromptService,
    private readonly status: SystemStatusService,
    @Inject(AI_CONFIG) private readonly config: AiConfig,
    @Inject(AI_USAGE_POLICY) private readonly policy: AiUsagePolicy,
  ) {}

  // ── Configuration ───────────────────────────────────────────────────────────────────────────

  async configView(): Promise<AdminAiConfigView> {
    const row = await this.prisma.aiRuntimeSettings.findUnique({ where: { id: 1 } });
    return this.view(overridesOf(row), row?.updatedAt ?? null);
  }

  async setConfig(actor: AiActor, input: AdminAiConfigInput): Promise<AdminAiConfigResponse> {
    const next = overridesFromInput(input);
    const refusal = modelRefusal(next.model, this.config.modelOptions);
    if (refusal) {
      await this.refused(
        'admin.ai.config_changed',
        actor,
        { type: 'ai_config', id: 'runtime' },
        refusal,
        input,
      );
      throw validationFailed([
        {
          field: 'body.model',
          code: refusal,
          message: 'The model is not one of the server-configured options.',
        },
      ]);
    }
    const changed = await this.locked(async (tx) => {
      if (await this.replayOf(tx, 'admin.ai.config_changed', input.requestKey)) return false;
      const current = overridesOf(await tx.aiRuntimeSettings.findUnique({ where: { id: 1 } }));
      const data = {
        providerEnabled: next.providerEnabled,
        model: next.model,
        quotaDailyRequests: next.dailyRequests,
        quotaDailyTokens: next.dailyTokens,
        quotaMonthlyRequests: next.monthlyRequests,
        quotaMonthlyTokens: next.monthlyTokens,
        ratePerMinute: next.ratePerMinute,
        budgetMonthlyMicros:
          next.budgetMonthlyMicros === null ? null : BigInt(next.budgetMonthlyMicros),
      };
      await tx.aiRuntimeSettings.upsert({
        where: { id: 1 },
        create: { id: 1, ...data },
        update: data,
      });
      await this.audit(tx, 'admin.ai.config_changed', actor, {
        target: { type: 'ai_config', id: 'runtime' },
        details: {
          changed: !sameOverrides(current, next),
          reason: input.reason,
          attemptId: input.requestKey,
        },
        before: overridesAudit(current),
        after: overridesAudit(next),
      });
      return true;
    });
    return { changed, config: await this.configView() };
  }

  private async view(
    overrides: AiRuntimeOverrides,
    updatedAt: Date | null,
  ): Promise<AdminAiConfigView> {
    const [effective, apiKey, planQuotas, snapshot] = await Promise.all([
      this.gateway.settings(),
      this.config.secrets(),
      this.planQuotas(),
      this.status.read(),
    ]);
    const env = this.policy;
    const value = <T>(eff: T, environment: T, override: T | null) => ({
      effective: eff,
      environment,
      override,
    });
    return {
      provider: {
        id: this.config.provider,
        configured: this.config.provider !== 'none',
        apiKeyConfigured: apiKey !== undefined,
        adminEnabled: overrides.providerEnabled,
        enabled: effective.enabled,
      },
      model: {
        effective: effective.model,
        environment: this.config.model,
        override: overrides.model,
        options: [...this.config.modelOptions],
      },
      limits: {
        dailyRequests: value(
          effective.limits.dailyRequests,
          env.limits.dailyRequests,
          overrides.dailyRequests,
        ),
        dailyTokens: value(
          effective.limits.dailyTokens,
          env.limits.dailyTokens,
          overrides.dailyTokens,
        ),
        monthlyRequests: value(
          effective.limits.monthlyRequests,
          env.limits.monthlyRequests,
          overrides.monthlyRequests,
        ),
        monthlyTokens: value(
          effective.limits.monthlyTokens,
          env.limits.monthlyTokens,
          overrides.monthlyTokens,
        ),
      },
      ratePerMinute: value(effective.ratePerMinute, env.ratePerMinute, overrides.ratePerMinute),
      budgetMonthlyMicros: value(
        effective.budgetMonthlyMicros,
        env.budgetMonthlyMicros,
        overrides.budgetMonthlyMicros,
      ),
      currency: env.currency,
      planQuotas,
      killSwitch: { module: 'ai_coach', enabled: snapshot.modules.ai_coach },
      updatedAt: updatedAt ? updatedAt.toISOString() : null,
    };
  }

  /** Monthly AI limits of every published plan version (read-only here; edited as plan drafts). */
  private async planQuotas(): Promise<AdminAiPlanQuotaView[]> {
    const versions = await this.prisma.planVersion.findMany({
      where: { status: 'published' },
      select: {
        version: true,
        plan: { select: { key: true, sortOrder: true } },
        entitlements: {
          where: { key: { in: ['ai.monthly_requests', 'ai.monthly_tokens'] } },
          select: { key: true, limitValue: true },
        },
      },
    });
    return versions
      .sort((a, b) => a.plan.sortOrder - b.plan.sortOrder || a.plan.key.localeCompare(b.plan.key))
      .map((v) => {
        const limit = (key: string) => {
          const e = v.entitlements.find((x) => x.key === key);
          return e?.limitValue === null || e?.limitValue === undefined
            ? null
            : Number(e.limitValue);
        };
        return {
          planKey: v.plan.key,
          version: v.version,
          monthlyRequests: limit('ai.monthly_requests'),
          monthlyTokens: limit('ai.monthly_tokens'),
        };
      });
  }

  // ── Usage ───────────────────────────────────────────────────────────────────────────────────

  async usage(days: number, now = new Date()): Promise<AdminAiUsageView> {
    const window = usageWindow(now, days);
    const [groups, users] = await Promise.all([
      this.groups(window.from, window.toExclusive, null),
      this.prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(DISTINCT user_id)::bigint AS n FROM ai_usage_events
         WHERE created_at >= ${window.from} AND created_at < ${window.toExclusive}`,
    ]);
    const totals = emptyCounts();
    const byStatus: Record<string, number> = Object.fromEntries(
      AI_USAGE_STATUSES.map((s) => [s, 0]),
    );
    for (const g of groups) {
      addGroup(totals, g);
      byStatus[g.status] = (byStatus[g.status] ?? 0) + g.count;
    }
    return {
      days,
      from: window.fromDay,
      to: window.toDay,
      totals: { ...totals, users: Number(users[0]?.n ?? 0n), byStatus },
      daily: dailyCounts(groups, window.fromDay, days),
      models: [...countsBy(groups, (g) => `${g.provider}\u0000${g.model ?? ''}`).entries()].map(
        ([key, counts]) => {
          const [provider = '', model = ''] = key.split('\u0000');
          return { provider, model: model === '' ? null : model, ...counts };
        },
      ),
      features: [...countsBy(groups, (g) => g.feature).entries()].map(([feature, counts]) => ({
        feature,
        ...counts,
      })),
      errors: errorCounts(groups),
    };
  }

  async userUsage(
    actor: AiActor,
    userId: string,
    days: number,
    now = new Date(),
  ): Promise<AdminAiUserUsageView> {
    if (!actor.canReadUsers) {
      await this.auditLog.recordBestEffort({
        action: 'admin.access.denied',
        outcome: 'refused',
        actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
        target: { type: 'user', id: userId },
        details: {
          reason: 'role',
          permission: 'users.read',
          role: actor.role,
          route: '/api/v1/admin/ai/users/:userId/usage',
        },
      });
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'ADMIN_PERMISSION_DENIED',
        'This action needs the users.read permission too.',
      );
    }
    const user = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: { id: true },
    });
    if (!user) throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'No such account.');
    const window = usageWindow(now, days);
    const groups = await this.groups(window.from, window.toExclusive, userId);
    const totals = emptyCounts();
    for (const g of groups) addGroup(totals, g);
    // Audited before the answer leaves; a failed audit write fails the read (fail closed).
    await this.auditLog.record({
      action: 'admin.ai.user_usage_viewed',
      outcome: 'success',
      actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
      target: { type: 'user', id: userId },
      details: { days, actorRole: actor.role },
    });
    return {
      userId,
      days,
      from: window.fromDay,
      to: window.toDay,
      totals,
      daily: dailyCounts(groups, window.fromDay, days),
    };
  }

  /** Ledger groups of the window (metadata columns only), optionally for one account. */
  private async groups(from: Date, to: Date, userId: string | null): Promise<AiLedgerGroup[]> {
    const rows =
      userId === null
        ? await this.prisma.$queryRaw<GroupRow[]>`
            SELECT (created_at AT TIME ZONE 'UTC')::date AS day, provider, model, feature, status,
                   error_code, currency, COUNT(*)::bigint AS n,
                   SUM(input_tokens)::bigint AS input_tokens, SUM(output_tokens)::bigint AS output_tokens,
                   SUM(total_tokens)::bigint AS total_tokens, SUM(cost_micros)::bigint AS cost_micros
              FROM ai_usage_events
             WHERE created_at >= ${from} AND created_at < ${to}
             GROUP BY 1, 2, 3, 4, 5, 6, 7`
        : await this.prisma.$queryRaw<GroupRow[]>`
            SELECT (created_at AT TIME ZONE 'UTC')::date AS day, provider, model, feature, status,
                   error_code, currency, COUNT(*)::bigint AS n,
                   SUM(input_tokens)::bigint AS input_tokens, SUM(output_tokens)::bigint AS output_tokens,
                   SUM(total_tokens)::bigint AS total_tokens, SUM(cost_micros)::bigint AS cost_micros
              FROM ai_usage_events
             WHERE user_id = ${userId}::uuid AND created_at >= ${from} AND created_at < ${to}
             GROUP BY 1, 2, 3, 4, 5, 6, 7`;
    return rows.map((r) => ({
      day: r.day.toISOString().slice(0, 10),
      provider: r.provider,
      model: r.model,
      feature: r.feature,
      status: r.status,
      errorCode: r.error_code,
      currency: r.currency,
      count: Number(r.n),
      inputTokens: Number(r.input_tokens ?? 0n),
      outputTokens: Number(r.output_tokens ?? 0n),
      totalTokens: Number(r.total_tokens ?? 0n),
      costMicros: Number(r.cost_micros ?? 0n),
    }));
  }

  // ── Prompts ─────────────────────────────────────────────────────────────────────────────────

  async promptViews(): Promise<AdminAiPromptView[]> {
    const rows = await this.prisma.aiPromptVersion.findMany({
      select: {
        key: true,
        version: true,
        active: true,
        outputSchema: true,
        modelHint: true,
        template: true,
        createdAt: true,
      },
      orderBy: [{ key: 'asc' }, { version: 'asc' }],
    });
    const byKey = new Map<string, AdminAiPromptView>();
    for (const row of rows) {
      let view = byKey.get(row.key);
      if (!view) {
        view = { key: row.key, activeVersion: null, versions: [] };
        byKey.set(row.key, view);
      }
      if (row.active) view.activeVersion = row.version;
      view.versions.push({
        version: row.version,
        active: row.active,
        outputSchema: row.outputSchema,
        modelHint: row.modelHint,
        templateLength: Array.from(row.template).length,
        createdAt: row.createdAt.toISOString(),
      });
    }
    return [...byKey.values()];
  }

  async activatePrompt(
    actor: AiActor,
    key: string,
    input: AdminAiPromptActivateInput,
  ): Promise<AdminAiPromptActivateResponse> {
    let changed: boolean;
    try {
      changed = await this.locked(async (tx) => {
        if (await this.replayOf(tx, 'admin.ai.prompt_activated', input.requestKey)) return false;
        const before = await tx.aiPromptVersion.findFirst({
          where: { key, active: true },
          select: { version: true },
        });
        const row = await this.prompts.activateIn(tx, key, input.version);
        await this.audit(tx, 'admin.ai.prompt_activated', actor, {
          target: { type: 'ai_prompt', id: key },
          details: {
            changed: before?.version !== row.version,
            reason: input.reason,
            attemptId: input.requestKey,
          },
          before: { activeVersion: before?.version ?? null },
          after: { activeVersion: row.version },
        });
        return true;
      });
    } catch (error) {
      if (error instanceof AiPromptError && error.code === 'PROMPT_NOT_FOUND') {
        await this.refused(
          'admin.ai.prompt_activated',
          actor,
          { type: 'ai_prompt', id: key },
          'version_not_found',
          input,
        );
        throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'No such prompt version.');
      }
      throw error;
    }
    const prompt = (await this.promptViews()).find((p) => p.key === key);
    if (!prompt) throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'No such prompt.');
    return { changed, prompt };
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────────────────────

  private locked<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${AI_SETTINGS_LOCK_NAME}, 0))`;
      return work(tx);
    });
  }

  /** Whether this request key already wrote its success record (called under the lock). */
  private async replayOf(tx: Tx, action: AdminAuditAction, requestKey: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ one: number }[]>`
      SELECT 1 AS one FROM admin_audit_events
       WHERE action = ${action} AND outcome = 'success' AND details ->> 'attemptId' = ${requestKey}
       LIMIT 1`;
    return rows.length > 0;
  }

  private audit(
    tx: Tx,
    action: AdminAuditAction,
    actor: AiActor,
    event: {
      target: { type: string; id: string };
      details: AdminAuditPayload;
      before: AdminAuditPayload;
      after: AdminAuditPayload;
    },
  ): Promise<void> {
    return this.auditLog.record(
      {
        action,
        outcome: 'success',
        actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
        target: event.target,
        details: { ...event.details, actorRole: actor.role },
        before: event.before,
        after: event.after,
      },
      tx,
    );
  }

  private refused(
    action: AdminAuditAction,
    actor: AiActor,
    target: { type: string; id: string },
    refusal: string,
    input: { reason: string; requestKey: string },
  ): Promise<void> {
    return this.auditLog.recordBestEffort({
      action,
      outcome: 'refused',
      actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
      target,
      details: {
        refusal,
        reason: input.reason,
        attemptId: input.requestKey,
        actorRole: actor.role,
      },
    });
  }
}
