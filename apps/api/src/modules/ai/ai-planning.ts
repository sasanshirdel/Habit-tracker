import {
  addDays,
  checkSuggestionApply,
  periodContaining,
  suggestDaySchedule,
  type PlannerAvailability as EngineAvailability,
  type SuggestionExistingBlock,
  type SuggestionTaskInput,
} from '@habit/habit-engine';
import {
  AI_PLANNING_LIMITS,
  type AiBreakdownMilestone,
  type AiBreakdownTask,
  type AiWeekPlanBlock,
} from '@habit/shared-types';
import { z } from 'zod';
import { cleanText } from './ai-coach-context.js';

/**
 * Pure parts of AI goal breakdown and weekly planning (backlog P7-06, ADR-0066): the structured
 * output schemas the model must match, the clamping of its answer into safe values, the
 * deterministic week plan (the P4-10 engine, day by day) that is the ground truth for
 * feasibility, the feasibility filter, the ranking merge and the `<user-data>` context text.
 * No I/O, no clock: everything is passed in.
 */

const L = AI_PLANNING_LIMITS;
const DATE_TEXT = /^\d{4}-\d{2}-\d{2}$/;

// ── Structured output (what the model must answer) ──────────────────────────────────────────────

/** Eisenhower quadrant hint → the task's flags (P4-08). */
export const QUADRANTS = {
  do: { urgent: true, important: true },
  schedule: { urgent: false, important: true },
  delegate: { urgent: true, important: false },
  eliminate: { urgent: false, important: false },
} as const;

const modelDate = z.string().max(10).nullable().meta({ description: 'YYYY-MM-DD or null.' });

/**
 * `goal_breakdown`: 3..7 milestones, each with at most 10 tasks (the server keeps the first
 * {@link AI_PLANNING_LIMITS.tasksPerMilestoneMax}). Lengths are loose here and clamped after
 * parsing, so a slightly long title is cut instead of failing the whole answer.
 */
export const goalBreakdownOutputSchema = z.strictObject({
  milestones: z
    .array(
      z.strictObject({
        title: z.string().min(1).max(400),
        targetDate: modelDate,
        tasks: z
          .array(
            z.strictObject({
              title: z.string().min(1).max(400),
              estimateMinutes: z.int().min(1).max(10_000).nullable(),
              dueDate: modelDate,
              quadrant: z.enum(['do', 'schedule', 'delegate', 'eliminate']).nullable(),
            }),
          )
          .max(10),
      }),
    )
    .min(L.milestonesMin)
    .max(L.milestonesMax),
});
export type GoalBreakdownOutput = z.output<typeof goalBreakdownOutputSchema>;

/** `weekly_plan`: candidate keys in priority order, each with a short rationale. */
export const weeklyPlanOutputSchema = z.strictObject({
  blocks: z
    .array(
      z.strictObject({
        key: z.string().max(8),
        rationale: z.string().max(1000),
      }),
    )
    .max(L.weekBlocksMax * 2),
});
export type WeeklyPlanOutput = z.output<typeof weeklyPlanOutputSchema>;

// ── Clamping ────────────────────────────────────────────────────────────────────────────────────

/** A model-written title: one line, no tags or control characters, ≤ 120 characters; `null` if empty. */
export function clampTitle(text: string, max: number = L.titleMaxLength): string | null {
  const clean = cleanText(text, max).trim();
  return clean.length > 0 ? clean : null;
}

const isRealDate = (text: string) => {
  if (!DATE_TEXT.test(text)) return false;
  const d = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
};

/** The dates a breakdown may use: from max(goal start, today) to the goal's target date (if any). */
export function breakdownRange(
  goal: { startDate: string; targetDate: string | null },
  today: string,
): { start: string; end: string | null } {
  const start = goal.startDate > today ? goal.startDate : today;
  const end = goal.targetDate === null ? null : goal.targetDate < start ? start : goal.targetDate;
  return { start, end };
}

/**
 * A proposed date clamped into `range`: before the start → the start; after the end → the end;
 * with no end, more than a year after the start → `null`; malformed → `null`.
 */
export function clampDate(
  value: string | null | undefined,
  range: { start: string; end: string | null },
): string | null {
  if (value === null || value === undefined || !isRealDate(value)) return null;
  if (value < range.start) return range.start;
  if (range.end !== null) return value > range.end ? range.end : value;
  return value > addDays(range.start, 366) ? null : value;
}

/**
 * The model's breakdown as safe values: titles cleaned and cut, dates clamped into the goal's
 * range, estimates clamped to 1..480 minutes, at most 5 tasks per milestone, keys assigned
 * (`m1`, `m1.t1`…). Returns `null` when fewer than 3 usable milestones remain (→ invalid output).
 */
export function clampBreakdown(
  output: GoalBreakdownOutput,
  range: { start: string; end: string | null },
): AiBreakdownMilestone[] | null {
  const milestones: AiBreakdownMilestone[] = [];
  for (const m of output.milestones) {
    const title = clampTitle(m.title);
    if (title === null) continue;
    const key = `m${milestones.length + 1}`;
    const tasks: AiBreakdownTask[] = [];
    for (const t of m.tasks) {
      if (tasks.length >= L.tasksPerMilestoneMax) break;
      const taskTitle = clampTitle(t.title);
      if (taskTitle === null) continue;
      const flags = t.quadrant ? QUADRANTS[t.quadrant] : { urgent: null, important: null };
      tasks.push({
        key: `${key}.t${tasks.length + 1}`,
        title: taskTitle,
        estimatedMinutes:
          t.estimateMinutes === null ? null : Math.min(L.estimateMinutesMax, t.estimateMinutes),
        dueDate: clampDate(t.dueDate, range),
        urgent: flags.urgent,
        important: flags.important,
      });
    }
    milestones.push({ key, title, targetDate: clampDate(m.targetDate, range), tasks });
  }
  return milestones.length >= L.milestonesMin ? milestones : null;
}

// ── Week bounds ─────────────────────────────────────────────────────────────────────────────────

export type WeekStartSetting = 'saturday' | 'sunday' | 'monday';

/**
 * The week containing `date` for the user's week start. Weeks do not depend on the calendar
 * system (Solar Hijri or Gregorian only changes months and how dates are shown), so a Saturday
 * week is the same seven local dates in both.
 */
export function weekBounds(
  date: string,
  weekStart: WeekStartSetting,
  calendar: 'gregorian' | 'solar_hijri',
): { start: string; end: string; dates: string[] } {
  const { start, end } = periodContaining(date, 'week', { weekStart, calendar });
  return { start, end, dates: Array.from({ length: 7 }, (_, i) => addDays(start, i)) };
}

// ── The deterministic week plan ─────────────────────────────────────────────────────────────────

export interface WeekTaskInput extends SuggestionTaskInput {
  /** The task's start date; it is not proposed before it. */
  startDate: string | null;
}

export interface WeekPlanInput {
  dates: readonly string[];
  today: string;
  nowMinute: number;
  availability: EngineAvailability;
  /** Existing blocks of each date (kept exactly as they are). */
  blocksByDate: ReadonlyMap<string, readonly SuggestionExistingBlock[]>;
  /** Open top-level tasks, most pressing first. Tasks already planned this week are skipped. */
  tasks: readonly WeekTaskInput[];
  historyFactor: number | null;
}

export type WeekCandidate = Omit<AiWeekPlanBlock, 'rationale'>;

/**
 * The week's plan from the P4-10 engine (`suggestDaySchedule`), day by day from the first date
 * that is not past: each day gets at most {@link AI_PLANNING_LIMITS.weekBlocksPerDayMax} blocks
 * (the earliest the engine placed, which hold its highest-ranked tasks), and a task placed on one
 * day is not proposed again. Keys `b1`, `b2`… in date and start order.
 */
export function planWeek(input: WeekPlanInput): {
  candidates: WeekCandidate[];
  unplannedTasks: number;
} {
  const plannedThisWeek = new Set<string>();
  for (const blocks of input.blocksByDate.values()) {
    for (const b of blocks) if (b.taskId) plannedThisWeek.add(b.taskId);
  }
  const placed = new Set<string>();
  const candidates: WeekCandidate[] = [];
  const open = input.tasks.filter((t) => !plannedThisWeek.has(t.id));
  for (const date of input.dates) {
    if (date < input.today) continue;
    if (candidates.length >= L.weekBlocksMax) break;
    const tasks = open.filter(
      (t) => !placed.has(t.id) && (t.startDate === null || t.startDate <= date),
    );
    if (tasks.length === 0) continue;
    const result = suggestDaySchedule({
      date,
      today: input.today,
      nowMinute: input.nowMinute,
      availability: input.availability,
      blocks: input.blocksByDate.get(date) ?? [],
      tasks,
      historyFactor: input.historyFactor,
    });
    const room = Math.min(L.weekBlocksPerDayMax, L.weekBlocksMax - candidates.length);
    for (const b of result.blocks.slice(0, room)) {
      placed.add(b.taskId);
      candidates.push({
        key: `b${candidates.length + 1}`,
        taskId: b.taskId,
        title: b.title,
        date,
        startMinute: b.startMinute,
        endMinute: b.endMinute,
        bufferBeforeMinutes: b.bufferBeforeMinutes,
        bufferAfterMinutes: b.bufferAfterMinutes,
        reasons: b.reasons,
      });
    }
  }
  return { candidates, unplannedTasks: open.filter((t) => !placed.has(t.id)).length };
}

/**
 * The feasibility filter: every block is checked with the engine's own apply rules
 * (`checkSuggestionApply`) against the date's existing blocks, its available window, now, the
 * capacity and the block cap — together with the other kept blocks of that date. A block with a
 * problem is dropped (latest first for day-level problems) until each date is clean.
 */
export function feasibleBlocks<T extends WeekCandidate>(
  blocks: readonly T[],
  context: {
    today: string;
    nowMinute: number;
    availability: EngineAvailability;
    blocksByDate: ReadonlyMap<string, readonly SuggestionExistingBlock[]>;
  },
): { kept: T[]; dropped: T[] } {
  const dropped: T[] = [];
  const keptByDate = new Map<string, T[]>();
  for (const b of blocks) keptByDate.set(b.date, [...(keptByDate.get(b.date) ?? []), b]);
  for (const [date, list] of keptByDate) {
    let current = [...list];
    for (;;) {
      const problems = checkSuggestionApply({
        date,
        today: context.today,
        nowMinute: context.nowMinute,
        availability: context.availability,
        blocks: context.blocksByDate.get(date) ?? [],
        proposals: current,
      });
      if (problems.length === 0) break;
      const indexed = problems.find((p) => 'index' in p);
      const victim = indexed && 'index' in indexed ? indexed.index : current.length - 1;
      dropped.push(current[victim]!);
      current = current.filter((_, i) => i !== victim);
      if (current.length === 0) break;
    }
    keptByDate.set(date, current);
  }
  const keep = new Set([...keptByDate.values()].flat());
  return { kept: blocks.filter((b) => keep.has(b)), dropped };
}

/**
 * Merges the AI's answer into the candidates: the keys it named come first, in its order, with
 * its rationale (cleaned, ≤ 200 characters); unknown and repeated keys are ignored. Candidates it
 * left out are not planned (the AI may only rank and explain, never add or move a block).
 */
export function rankWeekPlan(
  candidates: readonly WeekCandidate[],
  output: WeeklyPlanOutput,
): AiWeekPlanBlock[] {
  const byKey = new Map(candidates.map((c) => [c.key, c]));
  const out: AiWeekPlanBlock[] = [];
  const seen = new Set<string>();
  for (const pick of output.blocks) {
    const candidate = byKey.get(pick.key);
    if (!candidate || seen.has(pick.key)) continue;
    seen.add(pick.key);
    out.push({ ...candidate, rationale: clampTitle(pick.rationale, L.rationaleMaxLength) });
  }
  return out;
}

/** The deterministic plan as blocks (no rationale). */
export const deterministicPlan = (candidates: readonly WeekCandidate[]): AiWeekPlanBlock[] =>
  candidates.map((c) => ({ ...c, rationale: null }));

// ── Context (user data only inside <user-data> blocks) ──────────────────────────────────────────

const hhmm = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** The goal and its existing milestones for `goal_breakdown`, as one `<user-data>` block. */
export function breakdownContext(input: {
  goal: { title: string; description: string | null; status: string };
  range: { start: string; end: string | null };
  milestones: readonly { title: string; targetDate: string | null; done: boolean }[];
}): string {
  const lines = [
    `<user-data source="goal" from="${input.range.start}" to="${input.range.end ?? 'open'}">`,
    `- goal: ${cleanText(input.goal.title, 200)} (status ${input.goal.status})`,
    ...(input.goal.description ? [`- description: ${cleanText(input.goal.description, 500)}`] : []),
    `- date range: ${input.range.start} to ${input.range.end ?? 'no end date'}`,
    ...input.milestones
      .slice(0, 20)
      .map(
        (m) =>
          `- existing milestone: ${cleanText(m.title, 120)}${m.targetDate ? ` (target ${m.targetDate})` : ''}${m.done ? ' (done)' : ''}`,
      ),
    '</user-data>',
  ];
  return lines.join('\n');
}

/** The candidate blocks for `weekly_plan`: one `- [bN]` line each, in one `<user-data>` block. */
export function weekPlanContext(input: {
  weekStart: string;
  weekEnd: string;
  candidates: readonly WeekCandidate[];
  dueDates: ReadonlyMap<string, string | null>;
}): string {
  return [
    `<user-data source="plan" from="${input.weekStart}" to="${input.weekEnd}">`,
    ...input.candidates.map((c) => {
      const due = input.dueDates.get(c.taskId);
      const reasons = c.reasons.length ? `; ${c.reasons.join(', ')}` : '';
      return `- [${c.key}] ${c.date} ${hhmm(c.startMinute)}-${hhmm(c.endMinute)} ${cleanText(c.title, 120)}${due ? ` (due ${due})` : ''}${reasons}`;
    }),
    '</user-data>',
  ].join('\n');
}
