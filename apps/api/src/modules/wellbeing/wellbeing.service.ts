import { Injectable } from '@nestjs/common';
import { addDays, localDateAt } from '@habit/habit-engine';
import {
  WELLBEING_LIMITS,
  type MoodRecord,
  type MoodRecordList,
  type WellbeingSettings,
  type WellbeingSummary,
} from '@habit/shared-types';
import type {
  MoodRecordCreateRequest,
  MoodRecordUpdateRequest,
  WellbeingRangeQuery,
  WellbeingSettingsSaveRequest,
} from '@habit/shared-validation';
import { validationFailed } from '../../common/validation/zod-validation.pipe.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { MoodRecord as MoodRecordRow } from '../../generated/prisma/client.js';
import { fromDbDate, toDbDate } from '../habits/index.js';

/** Not one of the user's records — missing and someone else's look the same. */
export class WellbeingNotFoundError extends Error {
  override readonly name = 'WellbeingNotFoundError';
  constructor() {
    super('mood record not found');
  }
}

/** The user has not opted in (or opted out): reads and writes are refused (403). */
export class WellbeingDisabledError extends Error {
  override readonly name = 'WellbeingDisabledError';
  constructor() {
    super('wellbeing tracking is off');
  }
}

/** A local date already holds the most records a day may keep (409 `CONFLICT`). */
export class WellbeingDailyLimitError extends Error {
  override readonly name = 'WellbeingDailyLimitError';
  constructor() {
    super('daily record limit reached');
  }
}

/** Earliest instant a check-in may be about (the engine's date range starts in 2000). */
const EARLIEST = Date.parse('2000-01-01T00:00:00Z');

export function toMoodRecord(row: MoodRecordRow): MoodRecord {
  return {
    id: row.id,
    recordedAt: row.recordedAt.toISOString(),
    localDate: fromDbDate(row.localDate),
    mood: row.mood,
    energy: row.energy,
    stress: row.stress,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function profileZone(db: DatabaseTransaction | PrismaService, userId: string) {
  const prefs = await db.userPreference.findUnique({
    where: { userId },
    select: { timezone: true },
  });
  return prefs?.timezone ?? 'UTC';
}

const round2 = (value: number | null) => (value === null ? null : Math.round(value * 100) / 100);

/**
 * Wellbeing check-ins (backlog P5-05, ADR-0053): an explicit opt-in (`wellbeing_settings`, no row
 * = off) gates every read and write of `mood_records`; deleting (one record or all) works whether
 * the feature is on or off, so the user can always remove their data. Owner-scoped everywhere:
 * another user's record is indistinguishable from a missing one. Nothing here logs values or notes.
 */
@Injectable()
export class WellbeingService {
  constructor(private readonly prisma: PrismaService) {}

  async settings(userId: string): Promise<WellbeingSettings> {
    const [row, recordCount] = await Promise.all([
      this.prisma.wellbeingSettings.findUnique({ where: { userId } }),
      this.prisma.moodRecord.count({ where: { userId } }),
    ]);
    return {
      enabled: row?.enabled ?? false,
      consentedAt: row?.consentedAt?.toISOString() ?? null,
      recordCount,
    };
  }

  /**
   * Opts in (consent recorded now, even when already on) or out. Opting out with `deleteData`
   * deletes every record in the same transaction; without it the records are kept (hidden and
   * read-only-by-export until the user opts in again or deletes them).
   */
  async saveSettings(
    userId: string,
    request: WellbeingSettingsSaveRequest,
    now = new Date(),
  ): Promise<WellbeingSettings> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.wellbeingSettings.findUnique({ where: { userId } });
      if (request.enabled) {
        const consentedAt = current?.enabled ? current.consentedAt : now;
        await tx.wellbeingSettings.upsert({
          where: { userId },
          create: { userId, enabled: true, consentedAt },
          update: { enabled: true, consentedAt },
        });
      } else {
        await tx.wellbeingSettings.upsert({
          where: { userId },
          create: { userId, enabled: false },
          update: { enabled: false },
        });
        if (request.deleteData === true) await tx.moodRecord.deleteMany({ where: { userId } });
      }
    });
    return this.settings(userId);
  }

  private async requireEnabled(db: DatabaseTransaction | PrismaService, userId: string) {
    const row = await db.wellbeingSettings.findUnique({
      where: { userId },
      select: { enabled: true },
    });
    if (!row?.enabled) throw new WellbeingDisabledError();
  }

  /** `from` / `to` with the defaults filled: the last 30 days to today in the profile zone. */
  private async range(userId: string, query: WellbeingRangeQuery, now: Date) {
    const zone = await profileZone(this.prisma, userId);
    const to =
      query.to ??
      (query.from
        ? addDays(query.from, WELLBEING_LIMITS.rangeDefaultDays - 1)
        : localDateAt(now, zone));
    const from = query.from ?? addDays(to, -(WELLBEING_LIMITS.rangeDefaultDays - 1));
    if (from > to || addDays(from, WELLBEING_LIMITS.rangeMaxDays - 1) < to) {
      throw validationFailed([
        {
          field: 'query.from',
          code: 'custom',
          message: `from must be on or before to, at most ${WELLBEING_LIMITS.rangeMaxDays} days`,
        },
      ]);
    }
    return { from, to };
  }

  async list(
    userId: string,
    query: WellbeingRangeQuery,
    now = new Date(),
  ): Promise<MoodRecordList> {
    await this.requireEnabled(this.prisma, userId);
    const { from, to } = await this.range(userId, query, now);
    const rows = await this.prisma.moodRecord.findMany({
      where: { userId, localDate: { gte: toDbDate(from), lte: toDbDate(to) } },
      orderBy: [{ localDate: 'desc' }, { recordedAt: 'desc' }, { id: 'desc' }],
    });
    return { from, to, data: rows.map(toMoodRecord) };
  }

  async summary(
    userId: string,
    query: WellbeingRangeQuery,
    now = new Date(),
  ): Promise<WellbeingSummary> {
    await this.requireEnabled(this.prisma, userId);
    const { from, to } = await this.range(userId, query, now);
    const rows = await this.prisma.$queryRaw<
      {
        date: string;
        count: number;
        mood: number | null;
        energy: number | null;
        stress: number | null;
      }[]
    >`
      SELECT to_char(local_date, 'YYYY-MM-DD') AS date, count(*)::int AS count,
             avg(mood)::float8 AS mood, avg(energy)::float8 AS energy, avg(stress)::float8 AS stress
      FROM mood_records
      WHERE user_id = ${userId}::uuid
        AND local_date BETWEEN ${from}::date AND ${to}::date
      GROUP BY local_date
      ORDER BY local_date`;
    return {
      from,
      to,
      days: rows.map((r) => ({
        date: r.date,
        count: r.count,
        mood: round2(r.mood),
        energy: round2(r.energy),
        stress: round2(r.stress),
      })),
    };
  }

  async create(
    userId: string,
    request: MoodRecordCreateRequest,
    now = new Date(),
  ): Promise<MoodRecord> {
    const recordedAt = request.recordedAt === undefined ? now : new Date(request.recordedAt);
    const time = recordedAt.getTime();
    if (time > now.getTime() + WELLBEING_LIMITS.futureSkewSeconds * 1000 || time < EARLIEST) {
      throw validationFailed([
        {
          field: 'body.recordedAt',
          code: 'custom',
          message: 'recordedAt must not be in the future (or before 2000)',
        },
      ]);
    }
    return this.prisma.$transaction(async (tx) => {
      await this.requireEnabled(tx, userId);
      const localDate = localDateAt(recordedAt, await profileZone(tx, userId));
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`wellbeing:${userId}:${localDate}`}))`;
      const count = await tx.moodRecord.count({
        where: { userId, localDate: toDbDate(localDate) },
      });
      if (count >= WELLBEING_LIMITS.recordsPerDayMax) throw new WellbeingDailyLimitError();
      const row = await tx.moodRecord.create({
        data: {
          userId,
          recordedAt,
          localDate: toDbDate(localDate),
          mood: request.mood,
          energy: request.energy,
          stress: request.stress,
          note: request.note,
        },
      });
      return toMoodRecord(row);
    });
  }

  async update(userId: string, id: string, request: MoodRecordUpdateRequest): Promise<MoodRecord> {
    return this.prisma.$transaction(async (tx) => {
      await this.requireEnabled(tx, userId);
      const row = await tx.moodRecord.findFirst({ where: { id: id.toLowerCase(), userId } });
      if (!row) throw new WellbeingNotFoundError();
      const next = {
        mood: request.mood === undefined ? row.mood : request.mood,
        energy: request.energy === undefined ? row.energy : request.energy,
        stress: request.stress === undefined ? row.stress : request.stress,
        note: request.note === undefined ? row.note : request.note,
      };
      if (next.mood === null && next.energy === null && next.stress === null) {
        throw validationFailed([
          {
            field: 'body.mood',
            code: 'custom',
            message: 'Record at least one of mood, energy or stress',
          },
        ]);
      }
      return toMoodRecord(await tx.moodRecord.update({ where: { id: row.id }, data: next }));
    });
  }

  /** Deletes one record for good; allowed whether the feature is on or off. */
  async remove(userId: string, id: string): Promise<void> {
    const { count } = await this.prisma.moodRecord.deleteMany({
      where: { id: id.toLowerCase(), userId },
    });
    if (count === 0) throw new WellbeingNotFoundError();
  }

  /** Deletes every record of the user; allowed whether the feature is on or off. */
  async removeAll(userId: string): Promise<{ deleted: number }> {
    const { count } = await this.prisma.moodRecord.deleteMany({ where: { userId } });
    return { deleted: count };
  }
}
