import { defineTool, type AiTool } from '@habit/ai';
import {
  AI_TOOL_LIMITS,
  type AiContextSource,
  type AiToolName,
  type AiToolRefusalReason,
  type AiToolResultType,
  type AiToolRisk,
} from '@habit/shared-types';
import {
  habitCheckInSchema,
  habitCreateSchema,
  habitDateSchema,
  habitNameSchema,
  plannerBlockCreateSchema,
  plannerTitleSchema,
  taskCreateSchema,
  taskPrioritySchema,
  taskTitleSchema,
} from '@habit/shared-validation';
import { z } from 'zod';
import type { PrismaService } from '../../database/index.js';
import type { GoalProgressService } from '../goals/index.js';
import type { HabitCheckInService, HabitService } from '../habits/index.js';
import type { PlannerService } from '../planner/index.js';
import type { TaskService } from '../tasks/index.js';

/**
 * The server-side allowlist of AI tools (backlog P7-04, ADR-0064). The model only ever sees these
 * tools, and only those whose data source the user shares. Each tool declares:
 *
 * - `risk`: `read` tools run inside the turn (owner-scoped lookups); `write` tools are only ever
 *   **proposals** that change nothing until the user confirms them. There are no destructive tools
 *   (no deletes, no account, security or export actions).
 * - `source`: the `ai_settings` toggle that must be on, at proposal and again at confirm time.
 * - `prepare`: the ownership and eligibility check of the model-supplied input. Ids from the model
 *   are never trusted: they are looked up with the requesting user's id, and another user's record
 *   answers exactly like a missing one.
 * - `run`: the call into the existing domain service (its own authorization, validation and
 *   idempotency), always as the requesting user.
 */

export interface AiToolDeps {
  readonly prisma: PrismaService;
  readonly tasks: TaskService;
  readonly habits: HabitService;
  readonly checkIns: HabitCheckInService;
  readonly planner: PlannerService;
  readonly goalProgress: GoalProgressService;
}

export interface AiToolContext {
  readonly userId: string;
  /** The user's local date (profile time zone). */
  readonly today: string;
  readonly now: Date;
  /** The action's id — the idempotency key handed to services that take one. */
  readonly actionId: string;
}

/** Facts `prepare` looked up for the preview (the user's own names; shown only to them). */
export type AiToolFacts = Readonly<Record<string, string>>;

export type AiToolPrepared =
  | { readonly ok: true; readonly facts: AiToolFacts }
  | { readonly ok: false; readonly reason: Exclude<AiToolRefusalReason, 'limit' | 'not_allowed'> };

export type AiToolOutcome =
  | { readonly kind: 'created'; readonly type: AiToolResultType; readonly id: string }
  | { readonly kind: 'data'; readonly data: unknown };

export interface AiToolDefinition<S extends z.ZodType = z.ZodType> {
  readonly tool: AiTool<AiToolName, S>;
  readonly risk: AiToolRisk;
  readonly source: AiContextSource;
  prepare(deps: AiToolDeps, ctx: AiToolContext, input: z.output<S>): Promise<AiToolPrepared>;
  preview(input: z.output<S>, facts: AiToolFacts): { en: string; fa: string };
  run(deps: AiToolDeps, ctx: AiToolContext, input: z.output<S>): Promise<AiToolOutcome>;
}

const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
/** Western digits → Persian digits (previews in `fa`). */
export const faDigits = (text: string) => text.replace(/[0-9]/g, (d) => FA_DIGITS[Number(d)]!);

const clip = (text: string) => Array.from(text).slice(0, AI_TOOL_LIMITS.previewMaxLength).join('');
const OK = (facts: AiToolFacts = {}): AiToolPrepared => ({ ok: true, facts });

const HH_MM = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/)
  .meta({ description: 'Local time HH:MM (24-hour).' });
const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h! * 60 + m!;
};

const PRIORITY_FA = { low: 'کم', medium: 'متوسط', high: 'زیاد', critical: 'بحرانی' } as const;
const KIND = {
  focus: { en: 'focus block', fa: 'بلوک تمرکز' },
  break: { en: 'break', fa: 'استراحت' },
  event: { en: 'event', fa: 'رویداد' },
} as const;
const WEEKDAY_EN = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WEEKDAY_FA = ['', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه', 'شنبه', 'یکشنبه'];

/** Domain request of `create_task` (also the confirm-time re-validation). */
const taskRequest = (input: CreateTaskInput) =>
  taskCreateSchema.safeParse({
    title: input.title,
    dueDate: input.dueDate ?? null,
    priority: input.priority ?? 'medium',
  });
const habitRequest = (input: CreateHabitInput) =>
  habitCreateSchema.safeParse({
    name: input.name,
    type: 'binary',
    schedule: input.daysOfWeek
      ? { kind: 'weekdays', daysOfWeek: input.daysOfWeek }
      : { kind: 'daily' },
  });
const blockRequest = (input: ScheduleBlockInput) =>
  plannerBlockCreateSchema.safeParse({
    date: input.date,
    startMinute: minutesOf(input.start),
    endMinute: minutesOf(input.end),
    kind: input.kind,
    title: input.title,
  });

// ── Tool argument schemas (what the model sees) ─────────────────────────────────────────────────

const createTaskArgs = z.strictObject({
  title: taskTitleSchema,
  dueDate: habitDateSchema.optional().meta({ description: 'Due date YYYY-MM-DD.' }),
  priority: taskPrioritySchema.optional(),
});
type CreateTaskInput = z.output<typeof createTaskArgs>;

const createHabitArgs = z.strictObject({
  name: habitNameSchema,
  daysOfWeek: z
    .array(z.number().int().min(1).max(7))
    .min(1)
    .max(7)
    .optional()
    .meta({ description: 'ISO weekdays (1 = Monday … 7 = Sunday); omitted = every day.' }),
});
type CreateHabitInput = z.output<typeof createHabitArgs>;

const logHabitArgs = z.strictObject({
  habitId: z.uuid().meta({ description: 'Id of one of the user’s yes/no habits.' }),
  date: habitDateSchema.optional().meta({ description: 'Local date YYYY-MM-DD; omitted = today.' }),
});
type LogHabitInput = z.output<typeof logHabitArgs>;

const scheduleBlockArgs = z.strictObject({
  date: habitDateSchema,
  start: HH_MM,
  end: HH_MM,
  kind: z.enum(['focus', 'break', 'event']),
  title: plannerTitleSchema,
});
type ScheduleBlockInput = z.output<typeof scheduleBlockArgs>;

const goalProgressArgs = z.strictObject({ goalId: z.uuid() });
const noArgs = z.strictObject({});

// ── The registry ────────────────────────────────────────────────────────────────────────────────

const createTask: AiToolDefinition<typeof createTaskArgs> = {
  tool: defineTool({
    name: 'create_task',
    description: 'Propose a new task for the user to confirm (nothing changes until they do).',
    args: createTaskArgs,
  }),
  risk: 'write',
  source: 'tasksGoals',
  async prepare(_deps, _ctx, input) {
    return taskRequest(input).success ? OK() : { ok: false, reason: 'invalid' };
  },
  preview(input) {
    const due = input.dueDate ? ` (due ${input.dueDate})` : '';
    const dueFa = input.dueDate ? ` (موعد ${faDigits(input.dueDate)})` : '';
    const pr = input.priority ? `, priority ${input.priority}` : '';
    const prFa = input.priority ? `، اولویت ${PRIORITY_FA[input.priority]}` : '';
    return {
      en: clip(`Create task “${input.title}”${due}${pr}`),
      fa: clip(`ساختن کار «${input.title}»${dueFa}${prFa}`),
    };
  },
  async run(deps, ctx, input) {
    const task = await deps.tasks.create(ctx.userId, taskRequest(input).data!, { now: ctx.now });
    return { kind: 'created', type: 'task', id: task.id };
  },
};

const createHabit: AiToolDefinition<typeof createHabitArgs> = {
  tool: defineTool({
    name: 'create_habit',
    description:
      'Propose a new yes/no habit (every day, or on the given weekdays) for the user to confirm.',
    args: createHabitArgs,
  }),
  risk: 'write',
  source: 'habits',
  async prepare(_deps, _ctx, input) {
    return habitRequest(input).success ? OK() : { ok: false, reason: 'invalid' };
  },
  preview(input) {
    const days = input.daysOfWeek;
    const en = days ? `on ${days.map((d) => WEEKDAY_EN[d]).join(', ')}` : 'every day';
    const fa = days ? `در روزهای ${days.map((d) => WEEKDAY_FA[d]).join('، ')}` : 'هر روز';
    return {
      en: clip(`Create habit “${input.name}”, ${en}`),
      fa: clip(`ساختن عادت «${input.name}»، ${fa}`),
    };
  },
  async run(deps, ctx, input) {
    const detail = await deps.habits.create(ctx.userId, habitRequest(input).data!, {
      now: ctx.now,
    });
    return { kind: 'created', type: 'habit', id: detail.habit.id };
  },
};

const logHabitCheckIn: AiToolDefinition<typeof logHabitArgs> = {
  tool: defineTool({
    name: 'log_habit_check_in',
    description:
      'Propose marking one of the user’s yes/no habits done for a day (today by default).',
    args: logHabitArgs,
  }),
  risk: 'write',
  source: 'habits',
  async prepare(deps, ctx, input) {
    const habit = await deps.prisma.habit.findFirst({
      where: { id: input.habitId.toLowerCase(), userId: ctx.userId, deletedAt: null },
      select: { name: true, type: true, archivedAt: true },
    });
    if (!habit) return { ok: false, reason: 'not_found' };
    if (habit.archivedAt !== null || (habit.type !== 'binary' && habit.type !== 'frequency')) {
      return { ok: false, reason: 'unsupported' };
    }
    if ((input.date ?? ctx.today) > ctx.today) return { ok: false, reason: 'invalid' };
    return OK({ habitName: habit.name });
  },
  preview(input, facts) {
    const day = input.date ? input.date : null;
    return {
      en: clip(`Mark habit “${facts.habitName ?? ''}” done ${day ? `on ${day}` : 'today'}`),
      fa: clip(
        `ثبت انجام عادت «${facts.habitName ?? ''}» ${day ? `در ${faDigits(day)}` : 'برای امروز'}`,
      ),
    };
  },
  async run(deps, ctx, input) {
    const request = habitCheckInSchema.parse({
      operationId: ctx.actionId,
      localDate: input.date ?? ctx.today,
      action: 'set',
      value: 1,
    });
    const result = await deps.checkIns.checkIn(ctx.userId, input.habitId.toLowerCase(), request, {
      now: ctx.now,
    });
    return { kind: 'created', type: 'check_in', id: result.checkIn.id };
  },
};

const scheduleBlock: AiToolDefinition<typeof scheduleBlockArgs> = {
  tool: defineTool({
    name: 'schedule_planner_block',
    description: 'Propose a focus block, break or event on the user’s day planner.',
    args: scheduleBlockArgs,
  }),
  risk: 'write',
  source: 'tasksGoals',
  async prepare(_deps, _ctx, input) {
    return blockRequest(input).success ? OK() : { ok: false, reason: 'invalid' };
  },
  preview(input) {
    const kind = KIND[input.kind];
    return {
      en: clip(`Plan ${kind.en} “${input.title}” on ${input.date}, ${input.start}–${input.end}`),
      fa: clip(
        `برنامه‌ریزی ${kind.fa} «${input.title}» در ${faDigits(input.date)}، ${faDigits(input.start)} تا ${faDigits(input.end)}`,
      ),
    };
  },
  async run(deps, ctx, input) {
    const block = await deps.planner.createBlock(ctx.userId, blockRequest(input).data!);
    return { kind: 'created', type: 'planner_block', id: block.id };
  },
};

const getGoalProgress: AiToolDefinition<typeof goalProgressArgs> = {
  tool: defineTool({
    name: 'get_goal_progress',
    description: 'Read the progress summary of one of the user’s goals.',
    args: goalProgressArgs,
  }),
  risk: 'read',
  source: 'tasksGoals',
  async prepare(deps, ctx, input) {
    const goal = await deps.prisma.goal.findFirst({
      where: { id: input.goalId.toLowerCase(), userId: ctx.userId, deletedAt: null },
      select: { title: true },
    });
    return goal ? OK({ goalTitle: goal.title }) : { ok: false, reason: 'not_found' };
  },
  preview(_input, facts) {
    return {
      en: clip(`Read progress of goal “${facts.goalTitle ?? ''}”`),
      fa: clip(`خواندن پیشرفت هدف «${facts.goalTitle ?? ''}»`),
    };
  },
  async run(deps, ctx, input) {
    const progress = await deps.goalProgress.get(ctx.userId, input.goalId.toLowerCase());
    return { kind: 'data', data: { goalId: progress.goalId, summary: progress.summary } };
  },
};

const listTodayTasks: AiToolDefinition<typeof noArgs> = {
  tool: defineTool({
    name: 'list_today_tasks',
    description: 'Read the user’s open tasks due today or overdue (at most 20).',
    args: noArgs,
  }),
  risk: 'read',
  source: 'tasksGoals',
  async prepare() {
    return OK();
  },
  preview() {
    return { en: 'Read today’s open tasks', fa: 'خواندن کارهای باز امروز' };
  },
  async run(deps, ctx) {
    const rows = await deps.prisma.task.findMany({
      where: {
        userId: ctx.userId,
        deletedAt: null,
        archivedAt: null,
        status: { in: ['todo', 'in_progress'] },
        dueDate: { lte: new Date(`${ctx.today}T00:00:00Z`) },
      },
      orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
      take: 20,
      select: { id: true, title: true, dueDate: true, priority: true, status: true },
    });
    return {
      kind: 'data',
      data: {
        tasks: rows.map((r) => ({
          id: r.id,
          title: r.title,
          dueDate: r.dueDate?.toISOString().slice(0, 10) ?? null,
          priority: r.priority,
          status: r.status,
        })),
      },
    };
  },
};

/** The allowlist, by name (sorted). */
export const AI_TOOL_REGISTRY: Readonly<Record<AiToolName, AiToolDefinition>> = {
  create_habit: createHabit as unknown as AiToolDefinition,
  create_task: createTask as unknown as AiToolDefinition,
  get_goal_progress: getGoalProgress as unknown as AiToolDefinition,
  list_today_tasks: listTodayTasks as unknown as AiToolDefinition,
  log_habit_check_in: logHabitCheckIn as unknown as AiToolDefinition,
  schedule_planner_block: scheduleBlock as unknown as AiToolDefinition,
};

export const isAiToolName = (name: string): name is AiToolName =>
  Object.prototype.hasOwnProperty.call(AI_TOOL_REGISTRY, name);

/** The tools offered to the model for the user's enabled sources. */
export function offeredTools(enabled: (source: AiContextSource) => boolean): AiTool[] {
  return Object.values(AI_TOOL_REGISTRY)
    .filter((def) => enabled(def.source))
    .map((def) => def.tool as AiTool);
}
