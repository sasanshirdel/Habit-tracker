import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import {
  historyFactor,
  localDateAt,
  type PlannerAvailability as EngineAvailability,
  type SuggestionExistingBlock,
} from '@habit/habit-engine';
import {
  AI_PLANNING_LIMITS,
  type AiGoalBreakdown,
  type AiPlanApplyResult,
  type AiPlanDraft,
  type AiPlanDraftKind,
  type AiPlanDraftStatus,
  type AiPlanFallbackReason,
  type AiWeekPlan,
  type AiWeekPlanBlock,
} from '@habit/shared-types';
import {
  goalMilestoneCreateSchema,
  taskCreateSchema,
  type AiGoalBreakdownRequest,
  type AiPlanApplyRequest,
  type AiWeekPlanRequest,
} from '@habit/shared-validation';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService } from '../../database/index.js';
import type { AiPlanDraft as DraftRow, Prisma } from '../../generated/prisma/client.js';
import { GoalProgressService } from '../goals/index.js';
import { fromDbDate, toDbDate } from '../habits/index.js';
import {
  localMinuteAt,
  PlannerService,
  SUGGESTION_HISTORY_SAMPLE,
  toAvailability,
} from '../planner/index.js';
import { TaskService } from '../tasks/index.js';
import { estimateTokens } from './ai-coach-context.js';
import { AiCoachDisabledError } from './ai-coach.service.js';
import { AiGateway } from './ai-gateway.js';
import {
  breakdownContext,
  breakdownRange,
  clampBreakdown,
  clampDate,
  clampTitle,
  deterministicPlan,
  feasibleBlocks,
  goalBreakdownOutputSchema,
  planWeek,
  rankWeekPlan,
  weekBounds,
  weekPlanContext,
  weeklyPlanOutputSchema,
  type WeekCandidate,
} from './ai-planning.js';
import { AiPromptService } from './ai-prompts.service.js';

export const PLANNING_PROMPT_KEYS = {
  goal_breakdown: { en: 'goal_breakdown.system.en', fa: 'goal_breakdown.system.fa' },
  weekly_plan: { en: 'weekly_plan.system.en', fa: 'weekly_plan.system.fa' },
} as const;

const MAX_OUTPUT_TOKENS = { goal_breakdown: 1500, weekly_plan: 1500 } as const;

/** Not one of the user's drafts or goals (→ 404, same as missing). */
export class AiPlanNotFoundError extends Error {
  override readonly name = 'AiPlanNotFoundError';
  constructor(readonly what: 'draft' | 'goal') {
    super(`${what} not found`);
  }
}
/** The tasks & goals source is off (→ 403 `AI_DISABLED`, `reason: source_disabled`). */
export class AiPlanSourceDisabledError extends Error {
  override readonly name = 'AiPlanSourceDisabledError';
}
/** The draft can no longer be applied or discarded (→ 409 `CONFLICT`, `details.reason`). */
export class AiPlanStateError extends Error {
  override readonly name = 'AiPlanStateError';
  constructor(readonly reason: 'expired' | 'discarded' | 'already_applied') {
    super(reason);
  }
}

/** 502 `AI_INVALID_OUTPUT`: the AI answered, but nothing usable (no values in the error). */
export const invalidOutput = () =>
  new ApiException(
    HttpStatus.BAD_GATEWAY,
    'AI_INVALID_OUTPUT',
    'The AI answer could not be used. Try again.',
    { reason: 'invalid_output' },
  );

const isInvalidOutput = (error: unknown) =>
  error instanceof ApiException &&
  error.code === 'AI_UNAVAILABLE' &&
  (error.details as { reason?: unknown } | undefined)?.reason === 'AI_INVALID_OUTPUT';

/** The gateway refusals a weekly plan falls back from (anything else propagates). */
function fallbackReasonOf(error: unknown): AiPlanFallbackReason | null {
  if (!(error instanceof ApiException)) return null;
  if (isInvalidOutput(error)) return 'invalid_output';
  switch (error.code) {
    case 'AI_UNAVAILABLE':
    case 'AI_CONTENT_BLOCKED':
      return 'ai_unavailable';
    case 'AI_QUOTA_EXCEEDED':
      return 'quota';
    case 'AI_RATE_LIMITED':
      return 'rate';
    case 'AI_BUDGET_EXHAUSTED':
      return 'budget';
    default:
      return null;
  }
}

export function toPlanDraft(row: DraftRow): AiPlanDraft {
  const kind = row.kind as AiPlanDraftKind;
  return {
    id: row.id,
    kind,
    status: row.status as AiPlanDraftStatus,
    goalId: row.goalId,
    breakdown: kind === 'goal_breakdown' ? (row.payload as unknown as AiGoalBreakdown) : null,
    weekPlan: kind === 'weekly_plan' ? (row.payload as unknown as AiWeekPlan) : null,
    result: (row.result ?? null) as AiPlanApplyResult | null,
    errorCode: row.errorCode,
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

const engineAvailability = (rows: Parameters<typeof toAvailability>[0]): EngineAvailability =>
  Object.fromEntries(
    toAvailability(rows).days.map((d) => [
      d.weekday,
      d.startMinute === null || d.endMinute === null
        ? null
        : { startMinute: d.startMinute, endMinute: d.endMinute },
    ]),
  );

/**
 * AI goal breakdown and weekly planning assistance (backlog P7-06, ADR-0066). Both answer a
 * **draft** that changes nothing: the user reviews it (unticks, edits titles and dates) and
 * applies it once. Applying claims the draft (`proposed → applying`, a conditional update only
 * one request can win), re-checks consent, the tasks & goals source and ownership, and creates
 * the kept items through the domain services as the user. A repeated apply returns the draft as
 * it ended. The weekly plan's times come only from the deterministic P4-10 engine and pass the
 * conflict check; the AI may only rank and explain them, and when AI is unavailable the plan is
 * the engine's alone. Owner-scoped; user data and AI text are never logged.
 */
@Injectable()
export class AiPlanningService {
  private readonly logger = new Logger('AiPlanning');

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: AiGateway,
    private readonly prompts: AiPromptService,
    private readonly tasks: TaskService,
    private readonly goalProgress: GoalProgressService,
    private readonly planner: PlannerService,
  ) {}

  /** Clock seam for tests. */
  protected now(): Date {
    return new Date();
  }

  private async requireSource(userId: string): Promise<void> {
    const settings = await this.prisma.aiSettings.findUnique({ where: { userId } });
    if (!settings?.enabled) throw new AiCoachDisabledError();
    if (!settings.sourceTasksGoals) throw new AiPlanSourceDisabledError();
  }

  private async prefs(userId: string) {
    const row = await this.prisma.userPreference.findUnique({
      where: { userId },
      select: { timezone: true, weekStart: true, calendar: true },
    });
    return {
      timeZone: row?.timezone ?? 'UTC',
      weekStart: row?.weekStart ?? 'monday',
      calendar: row?.calendar ?? 'gregorian',
    };
  }

  private async store(
    userId: string,
    data: {
      kind: AiPlanDraftKind;
      goalId?: string;
      weekStart?: string;
      payload: AiGoalBreakdown | AiWeekPlan;
      prompt: { key: string; version: number } | null;
    },
    now: Date,
  ): Promise<AiPlanDraft> {
    const row = await this.prisma.aiPlanDraft.create({
      data: {
        userId,
        kind: data.kind,
        status: 'proposed',
        goalId: data.goalId ?? null,
        weekStart: data.weekStart ? toDbDate(data.weekStart) : null,
        payload: data.payload as unknown as Prisma.InputJsonValue,
        promptKey: data.prompt?.key ?? null,
        promptVersion: data.prompt?.version ?? null,
        expiresAt: new Date(now.getTime() + AI_PLANNING_LIMITS.expiryMinutes * 60_000),
        createdAt: now,
      },
    });
    return toPlanDraft(row);
  }

  // ---- goal breakdown --------------------------------------------------------------------------

  async breakdown(
    userId: string,
    goalId: string,
    request: AiGoalBreakdownRequest,
  ): Promise<AiPlanDraft> {
    await this.requireSource(userId);
    const goal = await this.prisma.goal.findFirst({
      where: { id: goalId.toLowerCase(), userId, deletedAt: null },
      include: { milestones: { orderBy: { position: 'asc' }, take: 20 } },
    });
    if (!goal) throw new AiPlanNotFoundError('goal');
    const now = this.now();
    const { timeZone } = await this.prefs(userId);
    const today = localDateAt(now, timeZone);
    const range = breakdownRange(
      {
        startDate: fromDbDate(goal.startDate),
        targetDate: goal.targetDate ? fromDbDate(goal.targetDate) : null,
      },
      today,
    );
    const context = breakdownContext({
      goal: { title: goal.title, description: goal.description, status: goal.status },
      range,
      milestones: goal.milestones.map((m) => ({
        title: m.title,
        targetDate: m.targetDate ? fromDbDate(m.targetDate) : null,
        done: m.completedAt !== null,
      })),
    });
    const prompt = await this.prompts.render(PLANNING_PROMPT_KEYS.goal_breakdown[request.locale], {
      today,
    });
    const messages = [
      { role: 'system' as const, content: prompt.text },
      { role: 'system' as const, content: context },
      { role: 'user' as const, content: 'Break this goal down into milestones and tasks.' },
    ];
    let output;
    try {
      const result = await this.gateway.run(
        {
          userId,
          feature: 'goal_breakdown',
          requestId: request.requestId ?? randomUUID(),
          prompt: { key: prompt.key, version: prompt.version },
          estimatedTokens:
            estimateTokens(messages.map((m) => m.content).join('')) +
            MAX_OUTPUT_TOKENS.goal_breakdown,
        },
        (provider) =>
          provider.structured(messages, goalBreakdownOutputSchema, {
            schemaName: 'goal_breakdown',
            purpose: 'planning.goal_breakdown',
            maxOutputTokens: MAX_OUTPUT_TOKENS.goal_breakdown,
          }),
      );
      output = result.data;
    } catch (error) {
      if (isInvalidOutput(error)) throw invalidOutput();
      throw error;
    }
    const milestones = clampBreakdown(output, range);
    if (milestones === null) throw invalidOutput();
    return this.store(
      userId,
      {
        kind: 'goal_breakdown',
        goalId: goal.id,
        payload: { goalId: goal.id, range, milestones },
        prompt: { key: prompt.key, version: prompt.version },
      },
      now,
    );
  }

  // ---- weekly plan -----------------------------------------------------------------------------

  async weekPlan(userId: string, request: AiWeekPlanRequest): Promise<AiPlanDraft> {
    await this.requireSource(userId);
    const now = this.now();
    const prefs = await this.prefs(userId);
    const today = localDateAt(now, prefs.timeZone);
    const nowMinute = localMinuteAt(now, prefs.timeZone);
    const week = weekBounds(request.date ?? today, prefs.weekStart, prefs.calendar);
    const [blockRows, availabilityRows, tasks, history] = await Promise.all([
      this.prisma.plannerBlock.findMany({
        where: { userId, date: { gte: toDbDate(week.start), lte: toDbDate(week.end) } },
        select: {
          id: true,
          date: true,
          taskId: true,
          startMinute: true,
          endMinute: true,
          bufferBeforeMinutes: true,
          bufferAfterMinutes: true,
        },
      }),
      this.prisma.plannerAvailability.findMany({ where: { userId } }),
      this.prisma.task.findMany({
        where: {
          userId,
          parentId: null,
          archivedAt: null,
          deletedAt: null,
          status: { in: ['todo', 'in_progress'] },
          OR: [{ startDate: null }, { startDate: { lte: toDbDate(week.end) } }],
        },
        select: {
          id: true,
          title: true,
          status: true,
          priority: true,
          dueDate: true,
          startDate: true,
          urgent: true,
          important: true,
          estimatedMinutes: true,
        },
        orderBy: [{ dueDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
        take: 500,
      }),
      this.prisma.task.findMany({
        where: {
          userId,
          status: 'completed',
          deletedAt: null,
          estimatedMinutes: { not: null },
          actualMinutes: { not: null },
        },
        select: { estimatedMinutes: true, actualMinutes: true },
        orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
        take: SUGGESTION_HISTORY_SAMPLE,
      }),
    ]);
    const blocksByDate = new Map<string, SuggestionExistingBlock[]>();
    for (const row of blockRows) {
      const date = fromDbDate(row.date);
      const { date: _date, ...block } = row;
      blocksByDate.set(date, [...(blocksByDate.get(date) ?? []), block]);
    }
    const availability = engineAvailability(availabilityRows);
    const { candidates, unplannedTasks } = planWeek({
      dates: week.dates,
      today,
      nowMinute,
      availability,
      blocksByDate,
      tasks: tasks.map((t) => ({
        ...t,
        dueDate: t.dueDate ? fromDbDate(t.dueDate) : null,
        startDate: t.startDate ? fromDbDate(t.startDate) : null,
      })),
      historyFactor: historyFactor(history),
    });

    let blocks: AiWeekPlanBlock[] = deterministicPlan(candidates);
    let source: AiWeekPlan['source'] = 'deterministic';
    let fallbackReason: AiPlanFallbackReason | null = null;
    let prompt: { key: string; version: number } | null = null;
    if (candidates.length > 0) {
      const ai = await this.rankWithAi(userId, request, today, week, candidates, tasks);
      prompt = ai.prompt;
      if (ai.blocks) {
        blocks = ai.blocks;
        source = 'ai';
      } else {
        fallbackReason = ai.fallbackReason;
      }
    }
    // Ground truth: whatever the AI said, every block must still pass the conflict check.
    const { kept, dropped } = feasibleBlocks(blocks, {
      today,
      nowMinute,
      availability,
      blocksByDate,
    });
    return this.store(
      userId,
      {
        kind: 'weekly_plan',
        weekStart: week.start,
        payload: {
          weekStart: week.start,
          weekEnd: week.end,
          source,
          fallbackReason,
          blocks: kept,
          dropped: dropped.length + (candidates.length - blocks.length),
          unplannedTasks,
        },
        prompt,
      },
      now,
    );
  }

  private async rankWithAi(
    userId: string,
    request: AiWeekPlanRequest,
    today: string,
    week: { start: string; end: string },
    candidates: WeekCandidate[],
    tasks: readonly { id: string; dueDate: Date | null }[],
  ): Promise<
    | { blocks: AiWeekPlanBlock[]; prompt: { key: string; version: number } }
    | { blocks: null; fallbackReason: AiPlanFallbackReason; prompt: null }
  > {
    if (!(await this.gateway.available())) {
      return { blocks: null, fallbackReason: 'ai_unavailable', prompt: null };
    }
    const prompt = await this.prompts.render(PLANNING_PROMPT_KEYS.weekly_plan[request.locale], {
      today,
    });
    const dueDates = new Map(
      tasks.map((t) => [t.id, t.dueDate ? fromDbDate(t.dueDate) : null] as const),
    );
    const messages = [
      { role: 'system' as const, content: prompt.text },
      {
        role: 'system' as const,
        content: weekPlanContext({
          weekStart: week.start,
          weekEnd: week.end,
          candidates,
          dueDates,
        }),
      },
      { role: 'user' as const, content: 'Rank and explain these blocks for my week.' },
    ];
    try {
      const result = await this.gateway.run(
        {
          userId,
          feature: 'weekly_plan',
          requestId: request.requestId ?? randomUUID(),
          prompt: { key: prompt.key, version: prompt.version },
          estimatedTokens:
            estimateTokens(messages.map((m) => m.content).join('')) + MAX_OUTPUT_TOKENS.weekly_plan,
        },
        (provider) =>
          provider.structured(messages, weeklyPlanOutputSchema, {
            schemaName: 'weekly_plan',
            purpose: 'planning.weekly_plan',
            maxOutputTokens: MAX_OUTPUT_TOKENS.weekly_plan,
          }),
      );
      const ranked = rankWeekPlan(candidates, result.data);
      if (ranked.length === 0) {
        return { blocks: null, fallbackReason: 'invalid_output', prompt: null };
      }
      return { blocks: ranked, prompt: { key: prompt.key, version: prompt.version } };
    } catch (error) {
      const reason = fallbackReasonOf(error);
      if (reason === null) throw error;
      this.logger.log({ msg: 'weekly plan fallback', reason });
      return { blocks: null, fallbackReason: reason, prompt: null };
    }
  }

  // ---- drafts ----------------------------------------------------------------------------------

  private async expire(userId: string, now: Date) {
    await this.prisma.aiPlanDraft.updateMany({
      where: { userId, status: 'proposed', expiresAt: { lte: now } },
      data: { status: 'expired' },
    });
  }

  private async owned(userId: string, id: string): Promise<DraftRow> {
    const row = await this.prisma.aiPlanDraft.findFirst({
      where: { id: id.toLowerCase(), userId },
    });
    if (!row) throw new AiPlanNotFoundError('draft');
    return row;
  }

  async get(userId: string, id: string): Promise<AiPlanDraft> {
    await this.expire(userId, this.now());
    return toPlanDraft(await this.owned(userId, id));
  }

  async discard(userId: string, id: string): Promise<AiPlanDraft> {
    const now = this.now();
    await this.expire(userId, now);
    const row = await this.owned(userId, id);
    if (row.status === 'discarded') return toPlanDraft(row);
    if (row.status === 'expired') throw new AiPlanStateError('expired');
    if (row.status !== 'proposed') throw new AiPlanStateError('already_applied');
    const { count } = await this.prisma.aiPlanDraft.updateMany({
      where: { id: row.id, userId, status: 'proposed' },
      data: { status: 'discarded', decidedAt: now },
    });
    if (count === 0) return this.discard(userId, id);
    return toPlanDraft(await this.owned(userId, id));
  }

  /**
   * Applies the kept items of a draft exactly once. Repeated (or concurrent) applies return the
   * draft as it stands without creating anything again.
   */
  async apply(userId: string, id: string, request: AiPlanApplyRequest): Promise<AiPlanDraft> {
    await this.requireSource(userId);
    const now = this.now();
    await this.expire(userId, now);
    const row = await this.owned(userId, id);
    if (row.status === 'applying' || row.status === 'applied' || row.status === 'failed') {
      return toPlanDraft(row);
    }
    if (row.status === 'expired') throw new AiPlanStateError('expired');
    if (row.status === 'discarded') throw new AiPlanStateError('discarded');

    const { count } = await this.prisma.aiPlanDraft.updateMany({
      where: { id: row.id, userId, status: 'proposed', expiresAt: { gt: now } },
      data: { status: 'applying', decidedAt: now },
    });
    if (count === 0) return toPlanDraft(await this.owned(userId, id));

    const finish = async (
      status: 'applied' | 'failed',
      result: AiPlanApplyResult | null,
      code?: string,
    ) =>
      toPlanDraft(
        await this.prisma.aiPlanDraft.update({
          where: { id: row.id },
          data: {
            status,
            errorCode: code ?? null,
            ...(result ? { result: result as unknown as Prisma.InputJsonValue } : {}),
          },
        }),
      );
    try {
      const draft = toPlanDraft(row);
      const result =
        draft.kind === 'goal_breakdown'
          ? await this.applyBreakdown(userId, draft.breakdown!, request, now)
          : await this.applyWeek(userId, draft.weekPlan!, request, now);
      if (result === 'goal_missing') return await finish('failed', null, 'not_found');
      return await finish('applied', result);
    } catch (error) {
      this.logger.warn({ msg: 'ai plan apply failed', kind: row.kind });
      await finish('failed', null, 'execution_failed');
      throw error;
    }
  }

  private async applyBreakdown(
    userId: string,
    breakdown: AiGoalBreakdown,
    request: AiPlanApplyRequest,
    now: Date,
  ): Promise<AiPlanApplyResult | 'goal_missing'> {
    // Ownership re-check at apply time: the goal must still be the user's and usable.
    const goal = await this.prisma.goal.findFirst({
      where: { id: breakdown.goalId, userId, deletedAt: null, archivedAt: null },
      select: { id: true },
    });
    if (!goal) return 'goal_missing';
    const edits = new Map(request.items.map((i) => [i.key, i]));
    const range = breakdown.range;
    const result: AiPlanApplyResult = {
      milestones: 0,
      tasks: 0,
      blocks: 0,
      skipped: 0,
      taskIds: [],
      blockIds: [],
    };
    const dateOf = (key: string, proposed: string | null) => {
      const edit = edits.get(key);
      return edit?.date === undefined ? proposed : clampDate(edit.date, range);
    };
    const titleOf = (key: string, proposed: string) => {
      const edit = edits.get(key);
      return (edit?.title !== undefined ? clampTitle(edit.title) : null) ?? proposed;
    };
    for (const milestone of breakdown.milestones) {
      if (edits.has(milestone.key)) {
        const parsed = goalMilestoneCreateSchema.safeParse({
          title: titleOf(milestone.key, milestone.title),
          targetDate: dateOf(milestone.key, milestone.targetDate),
        });
        try {
          if (!parsed.success) throw new Error('invalid');
          await this.goalProgress.addMilestone(userId, goal.id, parsed.data);
          result.milestones += 1;
        } catch {
          result.skipped += 1;
        }
      }
      for (const task of milestone.tasks) {
        if (!edits.has(task.key)) continue;
        const parsed = taskCreateSchema.safeParse({
          title: titleOf(task.key, task.title),
          goalId: goal.id,
          dueDate: dateOf(task.key, task.dueDate),
          estimatedMinutes: task.estimatedMinutes,
          urgent: task.urgent,
          important: task.important,
        });
        try {
          if (!parsed.success) throw new Error('invalid');
          const created = await this.tasks.create(userId, parsed.data, { now });
          result.tasks += 1;
          result.taskIds.push(created.id);
        } catch {
          result.skipped += 1;
        }
      }
    }
    return result;
  }

  private async applyWeek(
    userId: string,
    plan: AiWeekPlan,
    request: AiPlanApplyRequest,
    now: Date,
  ): Promise<AiPlanApplyResult> {
    const keep = new Set(request.items.map((i) => i.key));
    const selected = plan.blocks.filter((b) => keep.has(b.key));
    const result: AiPlanApplyResult = {
      milestones: 0,
      tasks: 0,
      blocks: 0,
      skipped: 0,
      taskIds: [],
      blockIds: [],
    };
    const byDate = new Map<string, AiWeekPlanBlock[]>();
    for (const b of selected) byDate.set(b.date, [...(byDate.get(b.date) ?? []), b]);
    const toRequest = (date: string, blocks: readonly AiWeekPlanBlock[]) => ({
      date,
      blocks: blocks.map((b) => ({
        taskId: b.taskId,
        startMinute: b.startMinute,
        endMinute: b.endMinute,
        bufferBeforeMinutes: b.bufferBeforeMinutes,
        bufferAfterMinutes: b.bufferAfterMinutes,
      })),
    });
    for (const [date, blocks] of byDate) {
      // The planner re-checks the whole date against the current plan (P4-10) in one
      // transaction; when something changed, each block is tried on its own.
      try {
        const applied = await this.planner.applySuggestions(userId, toRequest(date, blocks), {
          now,
        });
        result.blocks += applied.blocks.length;
        result.blockIds.push(...applied.blocks.map((b) => b.id));
        continue;
      } catch {
        // fall through to one by one
      }
      for (const block of blocks) {
        try {
          const applied = await this.planner.applySuggestions(userId, toRequest(date, [block]), {
            now,
          });
          result.blocks += applied.blocks.length;
          result.blockIds.push(...applied.blocks.map((b) => b.id));
        } catch {
          result.skipped += 1;
        }
      }
    }
    return result;
  }
}
