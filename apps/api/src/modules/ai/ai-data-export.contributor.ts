import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';

const isoDate = (value: Date | null) => (value ? value.toISOString().slice(0, 10) : null);

/**
 * The AI section (`ai`) of the user's data export (P7-02, ADR-0062 §6): the usage ledger as
 * metadata — feature, provider, model, prompt key and version, tokens, estimated cost, status,
 * error code, latency, times. It never contains a prompt or a model answer (the ledger stores
 * none). The quota counters are derived totals of the same rows and are left out. Account
 * deletion needs nothing here: both tables cascade from `users`.
 *
 * P7-03 (ADR-0063): the AI coach opt-in and source toggles (`settings`, `null` when never chosen)
 * and every conversation with its messages, oldest first. All three tables cascade from `users`.
 *
 * P7-04 (ADR-0064): every AI tool action (`toolActions`, oldest first) — tool, risk, status, the
 * validated input, both previews, the result reference, error code and times. Read-tool results
 * are never stored, so none are exported. The table cascades from `users`.
 */
@Injectable()
export class AiDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'ai';
  readonly tables = {
    ai_usage_events: 'included',
    ai_usage_counters: { excluded: 'Derived totals of ai_usage_events (quota counters).' },
    ai_settings: 'included',
    ai_conversations: 'included',
    ai_messages: 'included',
    ai_tool_actions: 'included',
    ai_plan_drafts: 'included',
  } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const rows = await db.aiUsageEvent.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const settings = await db.aiSettings.findUnique({ where: { userId } });
    const conversations = await db.aiConversation.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { messages: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    });
    const actions = await db.aiToolAction.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const drafts = await db.aiPlanDraft.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return {
      settings: settings
        ? {
            enabled: settings.enabled,
            consentedAt: settings.consentedAt?.toISOString() ?? null,
            sources: {
              habits: settings.sourceHabits,
              tasksGoals: settings.sourceTasksGoals,
              focus: settings.sourceFocus,
              insights: settings.sourceInsights,
              mood: settings.sourceMood,
              journal: settings.sourceJournal,
            },
            createdAt: settings.createdAt.toISOString(),
            updatedAt: settings.updatedAt.toISOString(),
          }
        : null,
      conversations: conversations.map((c) => ({
        id: c.id,
        title: c.title,
        locale: c.locale,
        archivedAt: c.archivedAt?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
        messages: c.messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          promptKey: m.promptKey,
          promptVersion: m.promptVersion,
          usageEventId: m.usageEventId,
          createdAt: m.createdAt.toISOString(),
        })),
      })),
      toolActions: actions.map((a) => ({
        id: a.id,
        conversationId: a.conversationId,
        messageId: a.messageId,
        tool: a.toolName,
        risk: a.risk,
        status: a.status,
        input: a.input,
        preview: { en: a.previewEn, fa: a.previewFa },
        resultType: a.resultType,
        resultId: a.resultId,
        errorCode: a.errorCode,
        expiresAt: a.expiresAt.toISOString(),
        decidedAt: a.decidedAt?.toISOString() ?? null,
        executedAt: a.executedAt?.toISOString() ?? null,
        createdAt: a.createdAt.toISOString(),
      })),
      planDrafts: drafts.map((d) => ({
        id: d.id,
        kind: d.kind,
        status: d.status,
        goalId: d.goalId,
        weekStart: d.weekStart ? isoDate(d.weekStart) : null,
        payload: d.payload,
        result: d.result,
        errorCode: d.errorCode,
        promptKey: d.promptKey,
        promptVersion: d.promptVersion,
        expiresAt: d.expiresAt.toISOString(),
        decidedAt: d.decidedAt?.toISOString() ?? null,
        createdAt: d.createdAt.toISOString(),
      })),
      usageEvents: rows.map((row) => ({
        id: row.id,
        requestId: row.requestId,
        feature: row.feature,
        provider: row.provider,
        model: row.model,
        promptKey: row.promptKey,
        promptVersion: row.promptVersion,
        status: row.status,
        errorCode: row.errorCode,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        totalTokens: row.totalTokens,
        estimatedCostMicros: Number(row.costMicros),
        currency: row.currency,
        latencyMs: row.latencyMs,
        quotaDay: isoDate(row.quotaDay),
        createdAt: row.createdAt.toISOString(),
        completedAt: row.completedAt?.toISOString() ?? null,
      })),
    };
  }
}
