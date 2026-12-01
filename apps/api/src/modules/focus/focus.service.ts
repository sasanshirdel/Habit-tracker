import { Injectable } from '@nestjs/common';
import {
  addDays,
  applyFocusEvent,
  daysBetween,
  focusAnalytics,
  FocusAnalyticsInputError,
  FOCUS_DEFAULT_SETTINGS,
  focusTargetPercent,
  FocusTransitionError,
  localDateAt,
  nextBreakKind,
  plannedMinutesFor,
  ScheduleInputError,
  settleFocusTimer,
  zonedInstant,
  type FocusEnding,
  type FocusEvent,
  type FocusTimer,
} from '@habit/habit-engine';
import {
  FOCUS_LIMITS,
  type FocusAnalyticsLinkTotals,
  type FocusAnalyticsReport,
  type FocusSession,
  type FocusSessionList,
  type FocusSettings,
  type FocusState,
} from '@habit/shared-types';
import type {
  FocusAnalyticsQuery,
  FocusCompleteRequest,
  FocusHistoryQuery,
  FocusSettingsSaveRequest,
  FocusStartRequest,
} from '@habit/shared-validation';
import { z } from 'zod';
import { decodeCursor, encodeCursor } from '../../common/pagination/pagination.js';
import { validationFailed } from '../../common/validation/zod-validation.pipe.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { Prisma } from '../../generated/prisma/client.js';

/** No such session (or task / goal to link) of this user — missing and someone else's look alike. */
export class FocusNotFoundError extends Error {
  override readonly name = 'FocusNotFoundError';
  constructor(readonly what: 'session' | 'task' | 'goal') {
    super(`${what} not found`);
  }
}

export type FocusWriteErrorCode =
  'VERSION_CONFLICT' | 'CONFLICT' | 'TASK_ARCHIVED' | 'GOAL_ARCHIVED';

/** Why a focus write was refused; the HTTP layer maps each to a 409 with this code. */
export class FocusWriteError extends Error {
  override readonly name = 'FocusWriteError';
  constructor(
    readonly code: FocusWriteErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const SESSION_INCLUDE = {
  task: { select: { id: true, title: true } },
  goal: { select: { id: true, title: true } },
} as const;

type SessionRow = Prisma.FocusSessionGetPayload<{ include: typeof SESSION_INCLUDE }>;
type SettingsRow = Prisma.FocusSettingsGetPayload<object>;
type Db = PrismaService | DatabaseTransaction;

export function toFocusSession(row: SessionRow): FocusSession {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    task: row.task ? { id: row.task.id, title: row.task.title } : null,
    goal: row.goal ? { id: row.goal.id, title: row.goal.title } : null,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    plannedMinutes: row.plannedMinutes,
    actualSeconds: row.actualSeconds,
    pausedMs: row.pausedMs,
    pausedAt: row.pausedAt?.toISOString() ?? null,
    interruptions: row.interruptions,
    note: row.note,
    version: row.version,
  };
}

export function toFocusSettings(row: SettingsRow | null): FocusSettings {
  if (!row) {
    return {
      ...FOCUS_DEFAULT_SETTINGS,
      autoStartBreaks: true,
      soundEnabled: true,
      version: 0,
      updatedAt: null,
    };
  }
  return {
    focusMinutes: row.focusMinutes,
    shortBreakMinutes: row.shortBreakMinutes,
    longBreakMinutes: row.longBreakMinutes,
    longBreakEvery: row.longBreakEvery,
    dailyTargetMinutes: row.dailyTargetMinutes,
    autoStartBreaks: row.autoStartBreaks,
    soundEnabled: row.soundEnabled,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

const timerOf = (row: SessionRow): FocusTimer => ({
  kind: row.kind,
  startedAt: row.startedAt.getTime(),
  plannedMinutes: row.plannedMinutes,
  pausedAt: row.pausedAt?.getTime() ?? null,
  pausedMs: row.pausedMs,
  interruptions: row.interruptions,
});

const versionConflict = (currentVersion: number) =>
  new FocusWriteError('VERSION_CONFLICT', 'The session changed since it was read', {
    currentVersion,
  });

const historyCursorSchema = z.strictObject({ s: z.iso.datetime(), i: z.uuid() });

/**
 * Focus sessions and the Pomodoro timer (backlog P5-01, ADR-0049). The server clock is the only
 * clock that counts: a segment's time comes from its stored timestamps through the pure engine
 * (`applyFocusEvent`, `settleFocusTimer`), never from the client. Every read and write first
 * **settles** the owner's active segment — one that ran out while nobody watched is completed at
 * its natural end (credited the planned length, no overrun), one paused for 12 hours is
 * abandoned at its pause — and, when breaks start automatically, opens the break that followed.
 * Writes are serialised per user (advisory lock); a partial unique index keeps at most one
 * active segment. Owner-scoped: another user's session answers 404.
 */
@Injectable()
export class FocusService {
  constructor(private readonly prisma: PrismaService) {}

  async getSettings(userId: string): Promise<FocusSettings> {
    return toFocusSettings(await this.prisma.focusSettings.findUnique({ where: { userId } }));
  }

  async saveSettings(userId: string, request: FocusSettingsSaveRequest): Promise<FocusSettings> {
    return this.prisma.$transaction(async (tx) => {
      await lockUser(tx, userId);
      const current = await tx.focusSettings.findUnique({ where: { userId } });
      const { expectedVersion, ...values } = request;
      const currentVersion = current?.version ?? 0;
      if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
        throw new FocusWriteError('VERSION_CONFLICT', 'The settings changed since they were read', {
          currentVersion,
        });
      }
      if (!current) {
        return toFocusSettings(await tx.focusSettings.create({ data: { userId, ...values } }));
      }
      const changed = (Object.keys(values) as (keyof typeof values)[]).some(
        (key) => values[key] !== current[key],
      );
      if (!changed) return toFocusSettings(current);
      return toFocusSettings(
        await tx.focusSettings.update({
          where: { userId },
          data: { ...values, version: { increment: 1 } },
        }),
      );
    });
  }

  /** The timer as of now: the active segment, the last ended one, settings and today's totals. */
  async state(userId: string, options: { now?: Date } = {}): Promise<FocusState> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await lockUser(tx, userId);
      await this.settle(tx, userId, now);
      return this.readState(tx, userId, now);
    });
  }

  async start(
    userId: string,
    request: FocusStartRequest,
    options: { now?: Date } = {},
  ): Promise<FocusState> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await lockUser(tx, userId);
      await this.settle(tx, userId, now);
      const active = await tx.focusSession.findFirst({
        where: { userId, status: 'active' },
        select: { id: true },
      });
      if (active) {
        throw new FocusWriteError('CONFLICT', 'A session is already running', {
          reason: 'session_active',
          activeId: active.id,
        });
      }
      const settings = toFocusSettings(await tx.focusSettings.findUnique({ where: { userId } }));
      const taskId = request.taskId ? await linkableTask(tx, userId, request.taskId) : null;
      const goalId = request.goalId ? await linkableGoal(tx, userId, request.goalId) : null;
      try {
        await tx.focusSession.create({
          data: {
            userId,
            kind: request.kind,
            taskId,
            goalId,
            startedAt: now,
            plannedMinutes: request.plannedMinutes ?? plannedMinutesFor(request.kind, settings),
            note: request.note ?? null,
          },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new FocusWriteError('CONFLICT', 'A session is already running', {
            reason: 'session_active',
          });
        }
        throw error;
      }
      return this.readState(tx, userId, now);
    });
  }

  /** Pause, resume, extend, complete or abandon the active segment `id`. */
  async act(
    userId: string,
    id: string,
    event: FocusEvent,
    request: { expectedVersion?: number; note?: FocusCompleteRequest['note'] },
    options: { now?: Date } = {},
  ): Promise<FocusState> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await lockUser(tx, userId);
      await this.settle(tx, userId, now);
      const row = await tx.focusSession.findFirst({
        where: { id: id.toLowerCase(), userId },
        include: SESSION_INCLUDE,
      });
      if (!row) throw new FocusNotFoundError('session');
      if (row.status !== 'active') {
        // Finishing a segment that already ran out (and was settled) is not an error.
        if (event.type === 'complete' && row.status === 'completed') {
          return this.readState(tx, userId, now);
        }
        throw new FocusWriteError('CONFLICT', 'The session has ended', {
          reason: 'session_ended',
        });
      }
      if (request.expectedVersion !== undefined && request.expectedVersion !== row.version) {
        throw versionConflict(row.version);
      }
      let transition;
      try {
        transition = applyFocusEvent(timerOf(row), event, now.getTime());
      } catch (error) {
        if (error instanceof FocusTransitionError) {
          throw new FocusWriteError('CONFLICT', error.message, { reason: error.code });
        }
        throw error;
      }
      if (transition.kind === 'timer') {
        const timer = transition.timer;
        await tx.focusSession.update({
          where: { id: row.id },
          data: {
            plannedMinutes: timer.plannedMinutes,
            pausedAt: timer.pausedAt === null ? null : new Date(timer.pausedAt),
            pausedMs: timer.pausedMs,
            interruptions: timer.interruptions,
            version: { increment: 1 },
          },
        });
      } else {
        await this.end(tx, userId, row, transition.ending, request.note);
      }
      return this.readState(tx, userId, now);
    });
  }

  async history(
    userId: string,
    query: FocusHistoryQuery,
    options: { now?: Date } = {},
  ): Promise<FocusSessionList> {
    const now = options.now ?? new Date();
    const timeZone = await profileTimeZone(this.prisma, userId);
    const to = query.to ?? localDateAt(now, timeZone);
    const from = query.from ?? addDays(to, -29);
    const span = daysBetween(from, to);
    if (span < 0 || span >= FOCUS_LIMITS.historyRangeMaxDays) {
      throw validationFailed([
        {
          field: 'query.from',
          code: 'custom',
          message: `from must be on or before to, at most ${FOCUS_LIMITS.historyRangeMaxDays} days`,
        },
      ]);
    }
    const range = {
      gte: new Date(zonedInstant(from, '00:00', timeZone)),
      lt: new Date(zonedInstant(addDays(to, 1), '00:00', timeZone)),
    };
    const where: Prisma.FocusSessionWhereInput = {
      userId,
      kind: query.kind,
      status: { in: ['completed', 'abandoned'] },
      startedAt: range,
    };
    const after = query.cursor ? decodeCursor(query.cursor, historyCursorSchema) : null;
    const [rows, totals] = await Promise.all([
      this.prisma.focusSession.findMany({
        where: after
          ? {
              ...where,
              OR: [
                { startedAt: { lt: new Date(after.s) } },
                { startedAt: new Date(after.s), id: { lt: after.i } },
              ],
            }
          : where,
        include: SESSION_INCLUDE,
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
      }),
      this.prisma.focusSession.groupBy({
        by: ['status'],
        where,
        _count: { _all: true },
        _sum: { actualSeconds: true },
      }),
    ]);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const completed = totals.find((t) => t.status === 'completed');
    const abandoned = totals.find((t) => t.status === 'abandoned');
    return {
      items: page.map(toFocusSession),
      nextCursor:
        rows.length > query.limit && last
          ? encodeCursor({ s: last.startedAt.toISOString(), i: last.id })
          : null,
      totals: {
        focusSeconds: completed?._sum.actualSeconds ?? 0,
        completedSessions: completed?._count._all ?? 0,
        abandonedSessions: abandoned?._count._all ?? 0,
      },
      from,
      to,
    };
  }

  /**
   * Focus analytics of a range (backlog P5-02, ADR-0050). Settles the active segment first (an
   * expired block is completed with its plan, ROADMAP #39), then reads the focus blocks of the
   * range and of the equal-length period before it and hands them to the pure `focusAnalytics`.
   */
  async analytics(
    userId: string,
    query: FocusAnalyticsQuery,
    options: { now?: Date } = {},
  ): Promise<FocusAnalyticsReport> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await lockUser(tx, userId);
      await this.settle(tx, userId, now);
      const [prefs, settingsRow] = await Promise.all([
        tx.userPreference.findUnique({
          where: { userId },
          select: { timezone: true, weekStart: true },
        }),
        tx.focusSettings.findUnique({ where: { userId } }),
      ]);
      const timeZone = prefs?.timezone ?? 'UTC';
      const today = localDateAt(now, timeZone);
      const length = ANALYTICS_RANGE_DAYS[query.range];
      const to = query.range === 'custom' ? (query.to ?? today) : today;
      const from = query.range === 'custom' ? (query.from ?? to) : addDays(to, -(length - 1));
      const dayCount = daysBetween(from, to) + 1;
      let windowStart: Date;
      try {
        windowStart = new Date(zonedInstant(addDays(from, -dayCount), '00:00', timeZone));
      } catch (error) {
        throw analyticsInputError(error);
      }
      const windowEnd = new Date(zonedInstant(addDays(to, 1), '00:00', timeZone));
      const rows = await tx.focusSession.findMany({
        where: {
          userId,
          kind: 'focus',
          status: { in: ['completed', 'abandoned'] },
          startedAt: { lt: windowEnd },
          endedAt: { gte: windowStart },
        },
        select: {
          id: true,
          kind: true,
          status: true,
          startedAt: true,
          endedAt: true,
          plannedMinutes: true,
          actualSeconds: true,
          taskId: true,
          goalId: true,
        },
      });
      let result;
      try {
        result = focusAnalytics({
          segments: rows.map((r) => ({
            ...r,
            startedAt: r.startedAt.getTime(),
            endedAt: r.endedAt?.getTime() ?? null,
          })),
          from,
          to,
          timeZone,
          weekStart: prefs?.weekStart ?? 'monday',
          dailyTargetMinutes: toFocusSettings(settingsRow).dailyTargetMinutes,
          today,
        });
      } catch (error) {
        throw analyticsInputError(error);
      }
      const [tasks, goals] = await Promise.all([
        tx.task.findMany({
          where: { userId, id: { in: result.topTasks.map((t) => t.id) } },
          select: { id: true, title: true },
        }),
        tx.goal.findMany({
          where: { userId, id: { in: result.topGoals.map((g) => g.id) } },
          select: { id: true, title: true },
        }),
      ]);
      const titled = (
        links: typeof result.topTasks,
        named: { id: string; title: string }[],
      ): FocusAnalyticsLinkTotals[] =>
        links.map((link) => ({
          ...link,
          title: named.find((n) => n.id === link.id)?.title ?? null,
        }));
      return {
        ...result,
        range: query.range,
        today,
        timeZone,
        topTasks: titled(result.topTasks, tasks),
        topGoals: titled(result.topGoals, goals),
      };
    });
  }

  /**
   * Ends what ran out or went stale before `now` (ADR-0049 §1), including a break that started
   * automatically and also ran out. Callers hold the user's lock.
   */
  private async settle(tx: DatabaseTransaction, userId: string, now: Date): Promise<void> {
    for (let round = 0; round < 3; round += 1) {
      const row = await tx.focusSession.findFirst({
        where: { userId, status: 'active' },
        include: SESSION_INCLUDE,
      });
      if (!row) return;
      const ending = settleFocusTimer(timerOf(row), now.getTime());
      if (!ending) return;
      await this.end(tx, userId, row, ending, undefined);
    }
  }

  /** Writes how a segment ended and, after a completed focus block, opens the automatic break. */
  private async end(
    tx: DatabaseTransaction,
    userId: string,
    row: SessionRow,
    ending: FocusEnding,
    note: string | null | undefined,
  ): Promise<void> {
    await tx.focusSession.update({
      where: { id: row.id },
      data: {
        status: ending.status,
        endedAt: new Date(ending.endedAt),
        actualSeconds: ending.actualSeconds,
        pausedMs: ending.pausedMs,
        pausedAt: null,
        interruptions: ending.interruptions,
        ...(note !== undefined ? { note } : {}),
        version: { increment: 1 },
      },
    });
    if (row.kind !== 'focus' || ending.status !== 'completed') return;
    const settings = toFocusSettings(await tx.focusSettings.findUnique({ where: { userId } }));
    if (!settings.autoStartBreaks) return;
    const endedAt = new Date(ending.endedAt);
    const timeZone = await profileTimeZone(tx, userId);
    const completedInCycle = await cycleCount(tx, userId, timeZone, endedAt);
    const kind = nextBreakKind(Math.max(1, completedInCycle), settings.longBreakEvery);
    await tx.focusSession.create({
      data: {
        userId,
        kind,
        startedAt: endedAt,
        plannedMinutes: plannedMinutesFor(kind, settings),
      },
    });
  }

  private async readState(tx: DatabaseTransaction, userId: string, now: Date): Promise<FocusState> {
    const timeZone = await profileTimeZone(tx, userId);
    const today = localDateAt(now, timeZone);
    const dayStart = new Date(zonedInstant(today, '00:00', timeZone));
    const dayEnd = new Date(zonedInstant(addDays(today, 1), '00:00', timeZone));
    const [settingsRow, active, lastEnded, totals] = await Promise.all([
      tx.focusSettings.findUnique({ where: { userId } }),
      tx.focusSession.findFirst({ where: { userId, status: 'active' }, include: SESSION_INCLUDE }),
      tx.focusSession.findFirst({
        where: { userId, status: { in: ['completed', 'abandoned'] } },
        include: SESSION_INCLUDE,
        orderBy: [{ endedAt: 'desc' }, { id: 'desc' }],
      }),
      tx.focusSession.groupBy({
        by: ['status'],
        where: {
          userId,
          kind: 'focus',
          status: { in: ['completed', 'abandoned'] },
          startedAt: { gte: dayStart, lt: dayEnd },
        },
        _count: { _all: true },
        _sum: { actualSeconds: true },
      }),
    ]);
    const settings = toFocusSettings(settingsRow);
    const completed = totals.find((t) => t.status === 'completed');
    const abandoned = totals.find((t) => t.status === 'abandoned');
    const focusSeconds = completed?._sum.actualSeconds ?? 0;
    const completedInCycle = await cycleCount(tx, userId, timeZone, now);
    return {
      serverNow: now.toISOString(),
      timeZone,
      active: active ? toFocusSession(active) : null,
      lastEnded: lastEnded ? toFocusSession(lastEnded) : null,
      settings,
      today: {
        date: today,
        focusSeconds,
        completedSessions: completed?._count._all ?? 0,
        abandonedSessions: abandoned?._count._all ?? 0,
        targetMinutes: settings.dailyTargetMinutes,
        targetPercent: focusTargetPercent(focusSeconds, settings.dailyTargetMinutes),
      },
      cycle: {
        completedInCycle,
        nextBreakKind: nextBreakKind(Math.max(1, completedInCycle), settings.longBreakEvery),
      },
    };
  }
}

const ANALYTICS_RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90, custom: 0 } as const;

/** An analytics range the engine cannot take (e.g. its previous period before 2000): 400. */
function analyticsInputError(error: unknown): Error {
  if (error instanceof FocusAnalyticsInputError || error instanceof ScheduleInputError) {
    return validationFailed([{ field: 'query.from', code: 'custom', message: error.message }]);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** Serialises the owner's timer writes (and the settle each one starts with). */
async function lockUser(tx: DatabaseTransaction, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`focus:${userId}`}))`;
}

async function profileTimeZone(db: Db, userId: string): Promise<string> {
  const prefs = await db.userPreference.findUnique({
    where: { userId },
    select: { timezone: true },
  });
  return prefs?.timezone ?? 'UTC';
}

/**
 * Completed focus blocks of the current cycle as of `at`: those started on the local date of `at`
 * after the start of that day's latest long break (ADR-0049 §1 — a new day starts a new cycle).
 */
async function cycleCount(db: Db, userId: string, timeZone: string, at: Date): Promise<number> {
  const day = localDateAt(at, timeZone);
  const dayStart = new Date(zonedInstant(day, '00:00', timeZone));
  const lastLong = await db.focusSession.findFirst({
    where: { userId, kind: 'long_break', startedAt: { gte: dayStart, lte: at } },
    orderBy: { startedAt: 'desc' },
    select: { startedAt: true },
  });
  return db.focusSession.count({
    where: {
      userId,
      kind: 'focus',
      status: 'completed',
      startedAt: { gte: lastLong?.startedAt ?? dayStart, lte: at },
    },
  });
}

/** One of the user's tasks: not deleted (404), not archived (409 `TASK_ARCHIVED`). */
async function linkableTask(tx: DatabaseTransaction, userId: string, taskId: string) {
  const task = await tx.task.findFirst({
    where: { id: taskId.toLowerCase(), userId, deletedAt: null },
    select: { id: true, archivedAt: true },
  });
  if (!task) throw new FocusNotFoundError('task');
  if (task.archivedAt !== null) throw new FocusWriteError('TASK_ARCHIVED', 'The task is archived');
  return task.id;
}

/** One of the user's goals: not deleted (404), not archived (409 `GOAL_ARCHIVED`). */
async function linkableGoal(tx: DatabaseTransaction, userId: string, goalId: string) {
  const goal = await tx.goal.findFirst({
    where: { id: goalId.toLowerCase(), userId, deletedAt: null },
    select: { id: true, archivedAt: true },
  });
  if (!goal) throw new FocusNotFoundError('goal');
  if (goal.archivedAt !== null) throw new FocusWriteError('GOAL_ARCHIVED', 'The goal is archived');
  return goal.id;
}
