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
 */
@Injectable()
export class AiDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'ai';
  readonly tables = {
    ai_usage_events: 'included',
    ai_usage_counters: { excluded: 'Derived totals of ai_usage_events (quota counters).' },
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
    return {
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
