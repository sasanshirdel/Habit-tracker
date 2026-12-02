import { Injectable } from '@nestjs/common';
import {
  addDays,
  evaluateExperiment,
  experimentPhase,
  experimentProgress,
  experimentWindows,
  planExperimentAdvance,
  RECOMMENDATION_STAMPS,
  transitionRecommendation,
  type AnalyticsInput,
  type ExperimentSpec,
} from '@habit/habit-engine';
import {
  EXPERIMENT_LIMITS,
  EXPERIMENT_STATUSES,
  type Experiment,
  type ExperimentDuration,
  type ExperimentEvaluation,
  type ExperimentList,
  type ExperimentMetricId,
  type ExperimentProgress,
  type ExperimentRuleKind,
  type ExperimentStatus,
  type ExperimentSubjectKind,
  type RecommendationOutcome,
  type RecommendationStatus,
} from '@habit/shared-types';
import {
  experimentPlanSchema,
  type ExperimentCreateRequest,
  type ExperimentListQuery,
  type ExperimentUpdateRequest,
  type ExperimentVersionRequest,
} from '@habit/shared-validation';
import { z } from 'zod';
import { decodeCursor, paginate } from '../../common/pagination/pagination.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { loadAnalyticsInput } from '../analytics/index.js';
import {
  fromDbDate,
  readScheduleContext,
  toDbDate,
  type ScheduleContext,
} from '../habits/index.js';
import type { ExperimentConflictReason } from './experiments.schemas.js';
import { lockRecommendations } from './recommendations.service.js';

/** Not one of the user's experiments (or recommendations) — missing and foreign look the same. */
export class ExperimentNotFoundError extends Error {
  override readonly name = 'ExperimentNotFoundError';
  constructor(readonly what: 'experiment' | 'recommendation' = 'experiment') {
    super(`${what} not found`);
  }
}

/** Why a write was refused; the HTTP layer maps each to 409. */
export class ExperimentWriteError extends Error {
  override readonly name = 'ExperimentWriteError';
  constructor(
    readonly code: 'VERSION_CONFLICT' | 'CONFLICT',
    message: string,
    readonly details: {
      currentVersion?: number;
      reason?: ExperimentConflictReason;
      status?: ExperimentStatus;
    },
  ) {
    super(message);
  }
}

/** A PATCHed rule that does not fit the stored metric (400 `VALIDATION_FAILED`). */
export class ExperimentInvalidPlanError extends Error {
  override readonly name = 'ExperimentInvalidPlanError';
  constructor(readonly issues: readonly z.core.$ZodIssue[]) {
    super('invalid experiment plan');
  }
}

type ExperimentRow = Prisma.ExperimentGetPayload<object>;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cursorSchema = z.strictObject({ c: z.iso.datetime(), i: z.uuid() });
/** Writes that load a user's analytics input may take a while on a long history. */
const TX = { timeout: 30_000, maxWait: 10_000 } as const;

const conflict = (reason: ExperimentConflictReason, message: string, status?: ExperimentStatus) =>
  new ExperimentWriteError('CONFLICT', message, { reason, ...(status ? { status } : {}) });

function specOf(row: ExperimentRow): ExperimentSpec {
  return {
    metricId: row.metricId as ExperimentMetricId,
    subject: {
      kind: row.subjectKind as ExperimentSubjectKind,
      id: row.subjectId,
      weekday: row.weekday,
    },
    successRule: { kind: row.ruleKind as ExperimentRuleKind, value: row.ruleValue },
    startDate: fromDbDate(row.startDate),
    durationDays: row.durationDays as ExperimentDuration,
  };
}

const windowOf = (row: ExperimentRow) => ({
  from: fromDbDate(row.startDate),
  to: fromDbDate(row.endDate),
});

/** The row as the API answers it. */
export function toExperiment(
  row: ExperimentRow,
  context: { today: string; name: string | null; progress: ExperimentProgress | null },
): Experiment {
  const status = row.status as ExperimentStatus;
  return {
    id: row.id,
    recommendationId: row.recommendationId,
    status,
    phase: experimentPhase(status, windowOf(row), context.today),
    hypothesis: row.hypothesis,
    change: row.change,
    metricId: row.metricId as ExperimentMetricId,
    subject: {
      kind: row.subjectKind as ExperimentSubjectKind,
      id: row.subjectId,
      weekday: row.weekday,
      name: context.name,
    },
    successRule: { kind: row.ruleKind as ExperimentRuleKind, value: row.ruleValue },
    baseline: { from: fromDbDate(row.baselineStart), to: fromDbDate(row.baselineEnd) },
    window: windowOf(row),
    durationDays: row.durationDays as ExperimentDuration,
    progress: context.progress,
    evaluation: (row.evaluation as unknown as ExperimentEvaluation | null) ?? null,
    outcome: row.outcome as RecommendationOutcome | null,
    conclusion: row.conclusion,
    startedAt: iso(row.startedAt),
    evaluatedAt: iso(row.evaluatedAt),
    cancelledAt: iso(row.cancelledAt),
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function habitNames(
  db: DatabaseTransaction | PrismaService,
  userId: string,
  rows: readonly ExperimentRow[],
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((r) => (r.subjectId ? [r.subjectId] : [])))];
  if (ids.length === 0) return new Map();
  const habits = await db.habit.findMany({
    where: { userId, id: { in: ids } },
    select: { id: true, name: true },
  });
  return new Map(habits.map((h) => [h.id, h.name]));
}

/** The user's analytics input covering every window of `rows` up to today (null: nothing to read). */
async function inputFor(
  tx: DatabaseTransaction,
  userId: string,
  context: ScheduleContext,
  rows: readonly ExperimentRow[],
): Promise<AnalyticsInput | null> {
  if (rows.length === 0) return null;
  let from = context.today;
  let to = fromDbDate(rows[0]!.baselineStart);
  for (const r of rows) {
    const start = fromDbDate(r.baselineStart);
    const end = fromDbDate(r.endDate);
    if (start < from) from = start;
    if (end > to) to = end;
  }
  if (to > context.today) to = context.today;
  if (from > to) return null;
  return loadAnalyticsInput(tx, userId, context, { from, to });
}

/**
 * Improvement experiments (backlog P6-05, ADR-0059). Measurement and evaluation are the pure
 * functions of `@habit/habit-engine` (`evaluateExperiment` over the P6-01 registry); this service
 * reads the user's data (`loadAnalyticsInput`, the same rows as every analytics read) and stores
 * the result, owner-scoped everywhere.
 *
 * Writes run under the same per-user advisory lock as the recommendation lifecycle, so an
 * experiment and the recommendation it moves never race. GETs never write: the phase (`running`,
 * `awaiting_evaluation`) and a running experiment's value so far are computed on read; the stored
 * state moves by `advanceUser` (the hourly worker job), `POST …/evaluate`, or at creation when the
 * window has already closed.
 */
@Injectable()
export class ExperimentService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    userId: string,
    query: ExperimentListQuery,
    options: { now?: Date } = {},
  ): Promise<ExperimentList> {
    const now = options.now ?? new Date();
    const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor, cursorSchema);
    const after: Prisma.ExperimentWhereInput =
      cursor === null
        ? {}
        : {
            OR: [
              { createdAt: { lt: new Date(cursor.c) } },
              { createdAt: new Date(cursor.c), id: { lt: cursor.i } },
            ],
          };
    return this.prisma.$transaction(async (tx) => {
      const context = await readScheduleContext(tx, userId, now);
      const [rows, grouped] = await Promise.all([
        tx.experiment.findMany({
          where: { userId, status: { in: query.status }, ...after },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: query.limit + 1,
        }),
        tx.experiment.groupBy({ by: ['status'], where: { userId }, _count: true }),
      ]);
      const page = paginate(rows, query.limit, (last) => ({
        c: last.createdAt.toISOString(),
        i: last.id,
      }));
      const data = await this.present(tx, userId, context, page.data);
      const counts = Object.fromEntries(EXPERIMENT_STATUSES.map((s) => [s, 0])) as Record<
        ExperimentStatus,
        number
      >;
      for (const g of grouped) counts[g.status as ExperimentStatus] = g._count;
      return { data, page: page.page, counts, today: context.today, calendar: context.calendar };
    }, TX);
  }

  async get(userId: string, id: string, options: { now?: Date } = {}): Promise<Experiment> {
    const now = options.now ?? new Date();
    if (!UUID.test(id)) throw new ExperimentNotFoundError();
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.experiment.findFirst({ where: { id: id.toLowerCase(), userId } });
      if (!row) throw new ExperimentNotFoundError();
      const context = await readScheduleContext(tx, userId, now);
      return (await this.present(tx, userId, context, [row]))[0]!;
    }, TX);
  }

  async create(
    userId: string,
    body: ExperimentCreateRequest,
    options: { now?: Date } = {},
  ): Promise<Experiment> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await lockRecommendations(tx, userId);
      const context = await readScheduleContext(tx, userId, now);
      this.checkStart(body.startDate, context.today);
      const [total, active] = await Promise.all([
        tx.experiment.count({ where: { userId } }),
        tx.experiment.count({ where: { userId, status: { in: ['planned', 'running'] } } }),
      ]);
      if (total >= EXPERIMENT_LIMITS.maxRows) {
        throw conflict('row_limit', 'You have too many experiments');
      }
      if (active >= EXPERIMENT_LIMITS.maxActive) {
        throw conflict('active_limit', 'Too many experiments are planned or running');
      }
      const subjectId = body.subject.kind === 'habit' ? body.subject.id!.toLowerCase() : null;
      if (subjectId !== null) {
        const habit = await tx.habit.findFirst({
          where: { id: subjectId, userId, deletedAt: null },
          select: { id: true },
        });
        if (!habit) throw conflict('subject_not_found', 'No such habit');
      }
      let recommendationId: string | null = null;
      if (body.recommendationId) {
        const rec = await tx.recommendation.findFirst({
          where: { id: body.recommendationId.toLowerCase(), userId },
        });
        if (!rec) throw new ExperimentNotFoundError('recommendation');
        const moved = transitionRecommendation(rec.status as RecommendationStatus, {
          to: 'experimenting',
          actor: 'user',
        });
        if (!moved.ok) {
          throw conflict('recommendation_not_accepted', 'The recommendation is not accepted');
        }
        await tx.recommendation.update({
          where: { id: rec.id },
          data: {
            status: 'experimenting',
            experimentStartedAt: now,
            version: { increment: 1 },
          },
        });
        recommendationId = rec.id;
      }
      const { baseline, window } = experimentWindows(body.startDate, body.durationDays);
      const started = body.startDate <= context.today;
      const row = await tx.experiment.create({
        data: {
          userId,
          recommendationId,
          status: started ? 'running' : 'planned',
          // Required texts: the schema refuses blank ones (its output type allows null).
          hypothesis: body.hypothesis!,
          change: body.change!,
          metricId: body.metricId,
          subjectKind: body.subject.kind,
          subjectId,
          weekday: body.subject.weekday ?? null,
          ruleKind: body.successRule.kind,
          ruleValue: body.successRule.value,
          baselineStart: toDbDate(baseline.from),
          baselineEnd: toDbDate(baseline.to),
          startDate: toDbDate(window.from),
          durationDays: body.durationDays,
          endDate: toDbDate(window.to),
          startedAt: started ? now : null,
        },
      });
      const final =
        window.to < context.today ? await this.complete(tx, userId, context, [row], now) : [row];
      return (await this.present(tx, userId, context, final))[0]!;
    }, TX);
  }

  async update(
    userId: string,
    id: string,
    body: ExperimentUpdateRequest,
    options: { now?: Date } = {},
  ): Promise<Experiment> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await lockRecommendations(tx, userId);
      const row = await this.locate(tx, userId, id, body.expectedVersion);
      const context = await readScheduleContext(tx, userId, now);
      const status = row.status as ExperimentStatus;
      if (status === 'cancelled') {
        throw conflict('invalid_transition', 'A cancelled experiment cannot change', status);
      }
      const plan =
        body.startDate !== undefined ||
        body.durationDays !== undefined ||
        body.successRule !== undefined;
      const data: Prisma.ExperimentUpdateInput = {};
      if (plan) {
        if (experimentPhase(status, windowOf(row), context.today) !== 'planned') {
          throw conflict('not_planned', 'Dates and rule change only before the start', status);
        }
        const spec = specOf(row);
        const rule = body.successRule ?? spec.successRule;
        const checked = experimentPlanSchema.safeParse({
          metricId: spec.metricId,
          subject: spec.subject,
          successRule: rule,
        });
        if (!checked.success) throw new ExperimentInvalidPlanError(checked.error.issues);
        const startDate = body.startDate ?? spec.startDate;
        const duration = body.durationDays ?? spec.durationDays;
        if (body.startDate !== undefined) this.checkStart(startDate, context.today);
        const { baseline, window } = experimentWindows(startDate, duration);
        Object.assign(data, {
          ruleKind: rule.kind,
          ruleValue: rule.value,
          baselineStart: toDbDate(baseline.from),
          baselineEnd: toDbDate(baseline.to),
          startDate: toDbDate(window.from),
          durationDays: duration,
          endDate: toDbDate(window.to),
        });
      }
      if (body.hypothesis != null) data.hypothesis = body.hypothesis;
      if (body.change != null) data.change = body.change;
      if (body.conclusion !== undefined) data.conclusion = body.conclusion;
      if (Object.keys(data).length === 0) {
        return (await this.present(tx, userId, context, [row]))[0]!;
      }
      const updated = await tx.experiment.update({
        where: { id: row.id },
        data: { ...data, version: { increment: 1 } },
      });
      return (await this.present(tx, userId, context, [updated]))[0]!;
    }, TX);
  }

  /** Cancels a planned or running experiment; its recommendation goes back to `accepted`. */
  async cancel(
    userId: string,
    id: string,
    body: ExperimentVersionRequest,
    options: { now?: Date } = {},
  ): Promise<Experiment> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await lockRecommendations(tx, userId);
      const row = await this.locate(tx, userId, id, body.expectedVersion);
      const status = row.status as ExperimentStatus;
      if (status !== 'planned' && status !== 'running') {
        throw conflict(
          'invalid_transition',
          'Only a planned or running experiment can be cancelled',
          status,
        );
      }
      const updated = await tx.experiment.update({
        where: { id: row.id },
        data: { status: 'cancelled', cancelledAt: now, version: { increment: 1 } },
      });
      await this.moveRecommendation(tx, userId, row.recommendationId, 'accepted', null, now);
      const context = await readScheduleContext(tx, userId, now);
      return (await this.present(tx, userId, context, [updated]))[0]!;
    }, TX);
  }

  /** Evaluates an experiment whose window has closed (what the hourly job does, on demand). */
  async evaluate(
    userId: string,
    id: string,
    body: ExperimentVersionRequest,
    options: { now?: Date } = {},
  ): Promise<Experiment> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await lockRecommendations(tx, userId);
      const row = await this.locate(tx, userId, id, body.expectedVersion);
      const status = row.status as ExperimentStatus;
      if (status !== 'planned' && status !== 'running') {
        throw conflict(
          'invalid_transition',
          'Only a planned or running experiment is evaluated',
          status,
        );
      }
      const context = await readScheduleContext(tx, userId, now);
      if (experimentPhase(status, windowOf(row), context.today) !== 'awaiting_evaluation') {
        throw conflict('window_open', 'The experiment window has not closed yet', status);
      }
      const [done] = await this.complete(tx, userId, context, [row], now);
      return (await this.present(tx, userId, context, [done!]))[0]!;
    }, TX);
  }

  /**
   * The system's moves for one user on their local today (the hourly job): starts planned
   * experiments whose start has come and evaluates those whose window has closed. Idempotent.
   */
  async advanceUser(
    userId: string,
    options: { now?: Date } = {},
  ): Promise<{ started: number; evaluated: number }> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await lockRecommendations(tx, userId);
      const context = await readScheduleContext(tx, userId, now);
      const rows = await tx.experiment.findMany({
        where: { userId, status: { in: ['planned', 'running'] } },
        orderBy: { id: 'asc' },
      });
      const plan = planExperimentAdvance(
        rows.map((r) => ({ id: r.id, status: r.status as ExperimentStatus, window: windowOf(r) })),
        context.today,
      );
      let started = 0;
      if (plan.start.length > 0) {
        const done = await tx.experiment.updateMany({
          where: { userId, id: { in: plan.start }, status: 'planned' },
          data: { status: 'running', startedAt: now, version: { increment: 1 } },
        });
        started = done.count;
      }
      const due = rows.filter((r) => plan.evaluate.includes(r.id));
      if (due.length > 0) await this.complete(tx, userId, context, due, now);
      return { started, evaluated: due.length };
    }, TX);
  }

  /** Users with planned or running experiments (not being deleted), by id, for the job. */
  async usersWithOpenExperiments(cursor: string | null, take: number): Promise<string[]> {
    const rows = await this.prisma.experiment.findMany({
      where: {
        status: { in: ['planned', 'running'] },
        user: { deletedAt: null },
        ...(cursor === null ? {} : { userId: { gt: cursor } }),
      },
      distinct: ['userId'],
      orderBy: { userId: 'asc' },
      take,
      select: { userId: true },
    });
    return rows.map((r) => r.userId);
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────

  private checkStart(startDate: string, today: string): void {
    if (
      startDate < addDays(today, -EXPERIMENT_LIMITS.startPastDays) ||
      startDate > addDays(today, EXPERIMENT_LIMITS.startFutureDays)
    ) {
      throw conflict('start_out_of_range', 'The start date is too far from today');
    }
  }

  private async locate(
    tx: DatabaseTransaction,
    userId: string,
    id: string,
    expectedVersion: number,
  ): Promise<ExperimentRow> {
    if (!UUID.test(id)) throw new ExperimentNotFoundError();
    const row = await tx.experiment.findFirst({ where: { id: id.toLowerCase(), userId } });
    if (!row) throw new ExperimentNotFoundError();
    if (row.version !== expectedVersion) {
      throw new ExperimentWriteError(
        'VERSION_CONFLICT',
        'The experiment changed since it was read',
        {
          currentVersion: row.version,
        },
      );
    }
    return row;
  }

  /** Evaluates closed rows, stores the results and moves their recommendations to `evaluated`. */
  private async complete(
    tx: DatabaseTransaction,
    userId: string,
    context: ScheduleContext,
    rows: readonly ExperimentRow[],
    now: Date,
  ): Promise<ExperimentRow[]> {
    const input = await inputFor(tx, userId, context, rows);
    const out: ExperimentRow[] = [];
    for (const row of rows) {
      const evaluation = evaluateExperiment(input!, specOf(row));
      const updated = await tx.experiment.update({
        where: { id: row.id },
        data: {
          status: 'completed',
          startedAt: row.startedAt ?? now,
          baselineValue: evaluation.baseline.value,
          baselineSamples: evaluation.baseline.sampleSize,
          resultValue: evaluation.result.value,
          resultSamples: evaluation.result.sampleSize,
          targetValue: evaluation.target,
          delta: evaluation.delta,
          outcome: evaluation.outcome,
          evaluation: evaluation as unknown as Prisma.InputJsonValue,
          rulesVersion: evaluation.rulesVersion,
          evaluatedAt: now,
          version: { increment: 1 },
        },
      });
      await this.moveRecommendation(
        tx,
        userId,
        row.recommendationId,
        'evaluated',
        evaluation.outcome,
        now,
      );
      out.push(updated);
    }
    return out;
  }

  /**
   * The system's move of the experiment's recommendation, when it is still `experimenting` (the
   * user may have archived it meanwhile — then it stays as it is).
   */
  private async moveRecommendation(
    tx: DatabaseTransaction,
    userId: string,
    recommendationId: string | null,
    to: 'evaluated' | 'accepted',
    outcome: RecommendationOutcome | null,
    now: Date,
  ): Promise<void> {
    if (recommendationId === null) return;
    const rec = await tx.recommendation.findFirst({
      where: { id: recommendationId, userId },
      select: { id: true, status: true },
    });
    if (!rec || rec.status !== 'experimenting') return;
    const moved = transitionRecommendation('experimenting', { to, actor: 'system', outcome });
    if (!moved.ok) return;
    await tx.recommendation.update({
      where: { id: rec.id },
      data: {
        status: to,
        [RECOMMENDATION_STAMPS[to]]: now,
        ...(moved.outcome === undefined ? {} : { outcome: moved.outcome }),
        version: { increment: 1 },
      },
    });
  }

  /** Answers rows with the habit names and, for running ones, the value so far. */
  private async present(
    tx: DatabaseTransaction,
    userId: string,
    context: ScheduleContext,
    rows: readonly ExperimentRow[],
  ): Promise<Experiment[]> {
    const running = rows.filter(
      (r) =>
        experimentPhase(r.status as ExperimentStatus, windowOf(r), context.today) === 'running',
    );
    const [names, input] = await Promise.all([
      habitNames(tx, userId, rows),
      inputFor(tx, userId, context, running),
    ]);
    return rows.map((row) =>
      toExperiment(row, {
        today: context.today,
        name: row.subjectId === null ? null : (names.get(row.subjectId) ?? null),
        progress:
          input !== null && running.includes(row) ? experimentProgress(input, specOf(row)) : null,
      }),
    );
  }
}

/** Every one of the user's experiments, oldest first (the data export). */
export async function exportExperiments(
  db: DatabaseTransaction,
  userId: string,
): Promise<Experiment[]> {
  const rows = await db.experiment.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const names = await habitNames(db, userId, rows);
  const { today } = await readScheduleContext(db, userId, new Date());
  return rows.map((row) =>
    toExperiment(row, {
      today,
      name: row.subjectId === null ? null : (names.get(row.subjectId) ?? null),
      progress: null,
    }),
  );
}
