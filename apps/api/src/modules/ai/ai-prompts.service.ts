import { Injectable } from '@nestjs/common';
import {
  AI_NAME_PATTERN,
  AiPromptError,
  PROMPT_KEY_MAX,
  PROMPT_KEY_PATTERN,
  renderPrompt,
  templateVariables,
  type PromptVariables,
} from '@habit/ai';
import { PrismaService } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';

/** A stored prompt version (system data; never holds user content). */
export interface AiPromptVersionRecord {
  readonly id: string;
  readonly key: string;
  readonly version: number;
  readonly template: string;
  readonly outputSchema: string | null;
  readonly modelHint: string | null;
  readonly notes: string | null;
  readonly active: boolean;
  readonly createdAt: Date;
}

export interface NewAiPromptVersion {
  readonly key: string;
  readonly template: string;
  readonly outputSchema?: string | null;
  readonly modelHint?: string | null;
  readonly notes?: string | null;
  /** Make the new version the active one in the same transaction. */
  readonly activate?: boolean;
}

export interface RenderedPrompt {
  readonly key: string;
  readonly version: number;
  readonly text: string;
  readonly outputSchema: string | null;
  readonly modelHint: string | null;
}

/**
 * Prompt versioning (backlog P7-01, ADR-0061 §6) over `ai_prompt_versions`. A change to a prompt
 * is a new version (rows are immutable — DB trigger); exactly one version per key may be active
 * (partial unique index) and calls resolve the active one, so a rollback is `activate(key, n-1)`.
 * The version used is returned with every render, for P7-02 usage records and audits.
 *
 * No route creates versions yet; the admin AI console (P10-09, ADR-0096) lists versions and
 * activates one (`activateIn`, audited).
 */
@Injectable()
export class AiPromptService {
  constructor(private readonly prisma: PrismaService) {}

  async createVersion(input: NewAiPromptVersion): Promise<AiPromptVersionRecord> {
    assertKey(input.key);
    templateVariables(input.template); // throws PROMPT_TEMPLATE_INVALID
    if (input.template.length === 0) throw new AiPromptError('PROMPT_TEMPLATE_INVALID', ['empty']);
    if (input.outputSchema != null && !AI_NAME_PATTERN.test(input.outputSchema)) {
      throw new AiPromptError('PROMPT_TEMPLATE_INVALID', ['output_schema']);
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`ai_prompt:${input.key}`}))`;
      const latest = await tx.aiPromptVersion.findFirst({
        where: { key: input.key },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      if (input.activate) {
        await tx.aiPromptVersion.updateMany({
          where: { key: input.key, active: true },
          data: { active: false },
        });
      }
      return tx.aiPromptVersion.create({
        data: {
          key: input.key,
          version: (latest?.version ?? 0) + 1,
          template: input.template,
          outputSchema: input.outputSchema ?? null,
          modelHint: input.modelHint ?? null,
          notes: input.notes ?? null,
          active: input.activate ?? false,
        },
      });
    });
  }

  /** Makes `version` the active one for `key` (and deactivates the previous one). */
  async activate(key: string, version: number): Promise<AiPromptVersionRecord> {
    return this.prisma.$transaction((tx) => this.activateIn(tx, key, version));
  }

  /**
   * `activate` inside the caller's transaction (P10-09, ADR-0096: the admin console activates a
   * version and writes its audit record in one transaction). Takes the per-key advisory lock.
   */
  async activateIn(
    tx: Prisma.TransactionClient,
    key: string,
    version: number,
  ): Promise<AiPromptVersionRecord> {
    assertKey(key);
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`ai_prompt:${key}`}))`;
    const row = await tx.aiPromptVersion.findUnique({ where: { key_version: { key, version } } });
    if (!row) throw new AiPromptError('PROMPT_NOT_FOUND', [key]);
    if (row.active) return row;
    await tx.aiPromptVersion.updateMany({
      where: { key, active: true },
      data: { active: false },
    });
    return tx.aiPromptVersion.update({ where: { id: row.id }, data: { active: true } });
  }

  async resolveActive(key: string): Promise<AiPromptVersionRecord> {
    assertKey(key);
    const row = await this.prisma.aiPromptVersion.findFirst({ where: { key, active: true } });
    if (!row) throw new AiPromptError('PROMPT_NOT_FOUND', [key]);
    return row;
  }

  async listVersions(key: string): Promise<AiPromptVersionRecord[]> {
    assertKey(key);
    return this.prisma.aiPromptVersion.findMany({ where: { key }, orderBy: { version: 'asc' } });
  }

  /** Renders the active version of `key` (literal `{{name}}` substitution, no evaluation). */
  async render(key: string, variables: PromptVariables = {}): Promise<RenderedPrompt> {
    const row = await this.resolveActive(key);
    return {
      key: row.key,
      version: row.version,
      text: renderPrompt(row.template, variables),
      outputSchema: row.outputSchema,
      modelHint: row.modelHint,
    };
  }
}

function assertKey(key: string): void {
  if (key.length > PROMPT_KEY_MAX || !PROMPT_KEY_PATTERN.test(key)) {
    throw new AiPromptError('PROMPT_KEY_INVALID');
  }
}
