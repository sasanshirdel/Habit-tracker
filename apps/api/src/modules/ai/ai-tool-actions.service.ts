import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { AiToolCall } from '@habit/ai';
import {
  AI_TOOL_LIMITS,
  type AiContextSources,
  type AiRefusedToolCall,
  type AiToolAction,
  type AiToolActionList,
  type AiToolActionStatus,
  type AiToolName,
  type AiToolResultType,
  type AiToolRisk,
} from '@habit/shared-types';
import type { AiToolActionListQuery } from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type {
  AiSettings as SettingsRow,
  AiToolAction as ActionRow,
  Prisma,
} from '../../generated/prisma/client.js';
import { GoalProgressService } from '../goals/index.js';
import { HabitCheckInService, HabitService } from '../habits/index.js';
import { PlannerService } from '../planner/index.js';
import { TaskService } from '../tasks/index.js';
import { AiCoachDataLoader } from './ai-coach-data.js';
import {
  AI_TOOL_REGISTRY,
  isAiToolName,
  offeredTools,
  type AiToolContext,
  type AiToolDeps,
  type AiToolFacts,
} from './ai-tools.registry.js';

/** Not one of the user's tool actions (→ 404, same as missing). */
export class AiToolActionNotFoundError extends Error {
  override readonly name = 'AiToolActionNotFoundError';
}
/** The action can no longer be confirmed or rejected (→ 409 `CONFLICT`, `details.reason`). */
export class AiToolActionStateError extends Error {
  override readonly name = 'AiToolActionStateError';
  constructor(readonly reason: 'expired' | 'rejected' | 'already_decided') {
    super(reason);
  }
}
/** The coach is off (→ 403 `AI_DISABLED`); thrown here so confirm needs a live opt-in. */
export class AiToolsDisabledError extends Error {
  override readonly name = 'AiToolsDisabledError';
}

export function sourcesOfSettings(row: SettingsRow): AiContextSources {
  return {
    habits: row.sourceHabits,
    tasksGoals: row.sourceTasksGoals,
    focus: row.sourceFocus,
    insights: row.sourceInsights,
    mood: row.sourceMood,
    journal: row.sourceJournal,
  };
}

/** A tool call that passed the allowlist, the source toggle, the caps and the ownership check. */
export interface AcceptedToolCall {
  readonly id: string;
  readonly index: number;
  readonly tool: AiToolName;
  readonly risk: AiToolRisk;
  readonly input: Record<string, unknown>;
  readonly preview: { en: string; fa: string };
  /** Result of a read tool, run inside the turn (never stored). */
  readonly data?: unknown;
}

const TERMINAL: readonly AiToolActionStatus[] = ['executed', 'failed'];

/** Machine-readable cause of a failed execution; never a message (it may echo input). */
export function errorCodeOf(error: unknown): string {
  if (error instanceof Error) {
    if (/NotFound/.test(error.name)) return 'not_found';
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z_]{1,40}$/.test(code)) return code.toLowerCase();
  }
  return 'execution_failed';
}

export function toToolAction(row: ActionRow, data?: unknown): AiToolAction {
  return {
    id: row.id,
    conversationId: row.conversationId,
    messageId: row.messageId,
    tool: row.toolName as AiToolName,
    risk: row.risk as AiToolRisk,
    status: row.status as AiToolActionStatus,
    input: (row.input ?? {}) as Record<string, unknown>,
    preview: { en: row.previewEn, fa: row.previewFa },
    result:
      row.resultType && row.resultId
        ? { type: row.resultType as AiToolResultType, id: row.resultId }
        : null,
    errorCode: row.errorCode,
    ...(data === undefined ? {} : { data }),
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    executedAt: row.executedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Controlled AI tools (backlog P7-04, ADR-0064). Turns the coach's validated tool calls into
 * `ai_tool_actions`: write tools become proposals that change nothing until the user confirms
 * them; read-only tools run in the turn as the user and are recorded as executed. Confirming runs
 * the action **once**: the `proposed → confirmed` transition is a conditional update only one
 * request can win, the input is re-validated and ownership re-checked at that moment, and the
 * domain service does the write with its own authorization and validation. Owner-scoped
 * throughout; input and previews are never logged.
 */
@Injectable()
export class AiToolActionsService {
  private readonly logger = new Logger('AiToolActions');
  private readonly deps: AiToolDeps;

  constructor(
    private readonly prisma: PrismaService,
    private readonly loader: AiCoachDataLoader,
    tasks: TaskService,
    habits: HabitService,
    checkIns: HabitCheckInService,
    planner: PlannerService,
    goalProgress: GoalProgressService,
  ) {
    this.deps = { prisma, tasks, habits, checkIns, planner, goalProgress };
  }

  /** Clock seam for tests. */
  protected now(): Date {
    return new Date();
  }

  /** The tools offered to the model for these sources. */
  toolsFor(sources: AiContextSources) {
    return offeredTools((source) => sources[source]);
  }

  private async context(userId: string, actionId: string, now: Date): Promise<AiToolContext> {
    const window = await this.loader.window(userId, now);
    return { userId, today: window.to, now, actionId };
  }

  /**
   * Checks the tool calls of one answer before anything is stored: allowlist, source toggle,
   * per-turn and per-day caps, input and ownership. Read tools run here (as the user).
   */
  async accept(
    userId: string,
    sources: AiContextSources,
    calls: readonly AiToolCall[],
  ): Promise<{ accepted: AcceptedToolCall[]; refused: AiRefusedToolCall[] }> {
    const accepted: AcceptedToolCall[] = [];
    const refused: AiRefusedToolCall[] = [];
    if (calls.length === 0) return { accepted, refused };
    const now = this.now();
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    let today = await this.prisma.aiToolAction.count({
      where: { userId, createdAt: { gt: since } },
    });
    for (const [index, call] of calls.entries()) {
      const name = call.name;
      if (!isAiToolName(name) || !sources[AI_TOOL_REGISTRY[name].source]) {
        refused.push({ tool: name, reason: 'not_allowed' });
        continue;
      }
      if (accepted.length >= AI_TOOL_LIMITS.proposalsPerTurn) {
        refused.push({ tool: name, reason: 'limit' });
        continue;
      }
      if (today >= AI_TOOL_LIMITS.proposalsPerDay) {
        refused.push({ tool: name, reason: 'limit' });
        continue;
      }
      const def = AI_TOOL_REGISTRY[name];
      const parsed = def.tool.args.safeParse(call.args);
      if (!parsed.success) {
        refused.push({ tool: name, reason: 'invalid' });
        continue;
      }
      const id = randomUUID();
      const ctx = await this.context(userId, id, now);
      const prepared = await def.prepare(this.deps, ctx, parsed.data);
      if (!prepared.ok) {
        refused.push({ tool: name, reason: prepared.reason });
        continue;
      }
      let data: unknown;
      if (def.risk === 'read') {
        const outcome = await def.run(this.deps, ctx, parsed.data);
        data = outcome.kind === 'data' ? outcome.data : null;
      }
      accepted.push({
        id,
        index,
        tool: name,
        risk: def.risk,
        input: parsed.data as Record<string, unknown>,
        preview: def.preview(parsed.data, prepared.facts as AiToolFacts),
        ...(data === undefined ? {} : { data }),
      });
      today += 1;
    }
    return { accepted, refused };
  }

  /** Stores the accepted calls of an answer (inside the coach's message transaction). */
  async record(
    tx: DatabaseTransaction,
    userId: string,
    conversationId: string,
    messageId: string,
    accepted: readonly AcceptedToolCall[],
  ): Promise<AiToolAction[]> {
    const now = this.now();
    const expiresAt = new Date(now.getTime() + AI_TOOL_LIMITS.expiryMinutes * 60_000);
    const out: AiToolAction[] = [];
    for (const call of accepted) {
      const read = call.risk === 'read';
      const row = await tx.aiToolAction.create({
        data: {
          id: call.id,
          userId,
          conversationId,
          messageId,
          toolName: call.tool,
          risk: call.risk,
          input: call.input as Prisma.InputJsonValue,
          previewEn: call.preview.en,
          previewFa: call.preview.fa,
          status: read ? 'executed' : 'proposed',
          idempotencyKey: `${messageId}:${call.index}`,
          expiresAt,
          createdAt: now,
          ...(read ? { decidedAt: now, executedAt: now } : {}),
        },
      });
      out.push(toToolAction(row, call.data));
    }
    return out;
  }

  // ---- reads ---------------------------------------------------------------------------------

  /** Marks the user's proposals past their expiry as `expired`. */
  private async expire(userId: string, now: Date) {
    await this.prisma.aiToolAction.updateMany({
      where: { userId, status: 'proposed', expiresAt: { lte: now } },
      data: { status: 'expired' },
    });
  }

  async list(userId: string, query: AiToolActionListQuery): Promise<AiToolActionList> {
    await this.expire(userId, this.now());
    const rows = await this.prisma.aiToolAction.findMany({
      where: {
        userId,
        ...(query.status ? { status: query.status } : {}),
        ...(query.conversationId ? { conversationId: query.conversationId.toLowerCase() } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
    });
    return { items: rows.map((row) => toToolAction(row)) };
  }

  private async owned(userId: string, id: string): Promise<ActionRow> {
    const row = await this.prisma.aiToolAction.findFirst({
      where: { id: id.toLowerCase(), userId },
    });
    if (!row) throw new AiToolActionNotFoundError();
    return row;
  }

  // ---- decisions -----------------------------------------------------------------------------

  async reject(userId: string, id: string): Promise<AiToolAction> {
    const now = this.now();
    await this.expire(userId, now);
    const row = await this.owned(userId, id);
    if (row.status === 'rejected') return toToolAction(row);
    if (row.status === 'expired') throw new AiToolActionStateError('expired');
    if (row.status !== 'proposed') throw new AiToolActionStateError('already_decided');
    const { count } = await this.prisma.aiToolAction.updateMany({
      where: { id: row.id, userId, status: 'proposed' },
      data: { status: 'rejected', decidedAt: now },
    });
    if (count === 0) return this.reject(userId, id);
    return toToolAction(await this.owned(userId, id));
  }

  /**
   * Confirms a proposal and runs it exactly once. A repeated (or concurrent) confirm returns the
   * action as it stands without running it again.
   */
  async confirm(userId: string, id: string): Promise<AiToolAction> {
    const settings = await this.prisma.aiSettings.findUnique({ where: { userId } });
    if (!settings?.enabled) throw new AiToolsDisabledError();
    const now = this.now();
    await this.expire(userId, now);
    const row = await this.owned(userId, id);
    if (row.status === 'confirmed' || TERMINAL.includes(row.status as AiToolActionStatus)) {
      return toToolAction(row);
    }
    if (row.status === 'expired') throw new AiToolActionStateError('expired');
    if (row.status === 'rejected') throw new AiToolActionStateError('rejected');

    // The claim: only one request moves it out of `proposed`.
    const { count } = await this.prisma.aiToolAction.updateMany({
      where: { id: row.id, userId, status: 'proposed', expiresAt: { gt: now } },
      data: { status: 'confirmed', decidedAt: now },
    });
    if (count === 0) return toToolAction(await this.owned(userId, id));

    const finish = async (
      data: Pick<
        Prisma.AiToolActionUpdateInput,
        'status' | 'errorCode' | 'resultType' | 'resultId'
      >,
    ) =>
      toToolAction(
        await this.prisma.aiToolAction.update({
          where: { id: row.id },
          data: { ...data, executedAt: this.now() },
        }),
      );

    if (!isAiToolName(row.toolName) || row.risk !== 'write') {
      return finish({ status: 'failed', errorCode: 'not_allowed' });
    }
    const def = AI_TOOL_REGISTRY[row.toolName];
    if (!sourcesOfSettings(settings)[def.source]) {
      return finish({ status: 'failed', errorCode: 'source_disabled' });
    }
    const parsed = def.tool.args.safeParse(row.input);
    if (!parsed.success) return finish({ status: 'failed', errorCode: 'invalid_input' });
    const ctx = await this.context(userId, row.id, now);
    try {
      const prepared = await def.prepare(this.deps, ctx, parsed.data);
      if (!prepared.ok) return await finish({ status: 'failed', errorCode: prepared.reason });
      const outcome = await def.run(this.deps, ctx, parsed.data);
      if (outcome.kind !== 'created') return await finish({ status: 'executed' });
      return await finish({ status: 'executed', resultType: outcome.type, resultId: outcome.id });
    } catch (error) {
      const errorCode = errorCodeOf(error);
      this.logger.warn({ msg: 'ai tool action failed', tool: row.toolName, errorCode });
      return finish({ status: 'failed', errorCode });
    }
  }
}
