import { Injectable } from '@nestjs/common';
import type { HabitActivityItem, HabitNote, Paginated } from '@habit/shared-types';
import {
  HABIT_NOTES_MAX_PER_HABIT,
  type HabitActivityQuery,
  type HabitNoteCreateRequest,
  type HabitNoteListQuery,
  type HabitNoteUpdateRequest,
} from '@habit/shared-validation';
import { z } from 'zod';
import { decodeCursor, paginate } from '../../common/pagination/pagination.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { lockHabitRow } from './habit-locks.js';
import { fromDbDate, toDbDate, toHabitNote } from './habit-mappers.js';
import { HabitNotFoundError, readScheduleContext } from './habit-schedule.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** No such note on this habit of yours (a missing note and another user's note look the same). */
export class HabitNoteNotFoundError extends Error {
  constructor() {
    super('Note not found.');
    this.name = 'HabitNoteNotFoundError';
  }
}

export type HabitNoteErrorCode =
  'DATE_IN_FUTURE' | 'HABIT_ARCHIVED' | 'VERSION_CONFLICT' | 'NOTE_LIMIT';

/** A note write the rules refuse (mapped onto 409/422 by the controller). */
export class HabitNoteError extends Error {
  constructor(
    readonly code: HabitNoteErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HabitNoteError';
  }
}

/** Keyset cursor of the notes and activity lists: the last row's creation instant and id. */
const timeCursorSchema = z.strictObject({ at: z.iso.datetime(), id: z.uuid() });
type TimeCursor = z.output<typeof timeCursorSchema>;

/** `(created_at, id) < cursor` — newest first, ties broken by id (UUIDv7, time-ordered). */
function before(cursor: TimeCursor | undefined) {
  if (!cursor) return {};
  const at = new Date(cursor.at);
  return { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: cursor.id } }] };
}
const NEWEST_FIRST = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

/**
 * Private notes and the activity log of one habit (backlog P3-09, ADR-0037) — the parts of the
 * habit detail page that are not already served by the habit, statuses and metrics reads.
 *
 * Notes live in `habit_notes` (ADR-0028; already in the data export and erased with the habit
 * and the account by cascade): owner-only, 1..5000 characters, optionally about one local day
 * (not after the user's today), at most {@link HABIT_NOTES_MAX_PER_HABIT} per habit. Archived
 * habits are read-only like for check-ins. Writes take the habit's row lock (shared with
 * check-ins and schedule changes) so the per-habit cap holds under concurrency.
 *
 * The activity log is read, never stored: the habit's creation, check-ins that changed a day
 * (`habit_check_ins.changed`), schedule changes (`habit_schedule_changes`) and notes, merged
 * newest first with one keyset cursor `(at, id)` over the three tables (each read `limit + 1`).
 */
@Injectable()
export class HabitDetailService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Notes ─────────────────────────────────────────────────────────────────────────────────────

  async listNotes(
    userId: string,
    habitId: string,
    query: HabitNoteListQuery,
  ): Promise<Paginated<HabitNote>> {
    const cursor =
      query.cursor === undefined ? undefined : decodeCursor(query.cursor, timeCursorSchema);
    return this.prisma.$transaction(async (tx) => {
      await this.readableHabit(tx, userId, habitId);
      const rows = await tx.habitNote.findMany({
        where: { habitId, userId, ...before(cursor) },
        orderBy: NEWEST_FIRST,
        take: query.limit + 1,
      });
      return paginate(rows.map(toHabitNote), query.limit, (last) => ({
        at: last.createdAt,
        id: last.id,
      }));
    });
  }

  async createNote(
    userId: string,
    habitId: string,
    body: HabitNoteCreateRequest,
    options: { now?: Date } = {},
  ): Promise<HabitNote> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await this.writableHabit(tx, userId, habitId);
      await this.checkDate(tx, userId, body.localDate, now);
      const count = await tx.habitNote.count({ where: { habitId } });
      if (count >= HABIT_NOTES_MAX_PER_HABIT) {
        throw new HabitNoteError(
          'NOTE_LIMIT',
          `A habit holds at most ${HABIT_NOTES_MAX_PER_HABIT} notes.`,
          { reason: 'note_limit', limit: HABIT_NOTES_MAX_PER_HABIT },
        );
      }
      const row = await tx.habitNote.create({
        data: {
          userId,
          habitId,
          body: body.body,
          localDate: body.localDate === null ? null : toDbDate(body.localDate),
        },
      });
      return toHabitNote(row);
    });
  }

  async updateNote(
    userId: string,
    habitId: string,
    noteId: string,
    body: HabitNoteUpdateRequest,
    options: { now?: Date } = {},
  ): Promise<HabitNote> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await this.writableHabit(tx, userId, habitId);
      const note = await this.ownNote(tx, userId, habitId, noteId);
      const nextBody = body.body ?? note.body;
      const nextDate =
        body.localDate === undefined
          ? note.localDate === null
            ? null
            : fromDbDate(note.localDate)
          : body.localDate;
      const currentDate = note.localDate === null ? null : fromDbDate(note.localDate);
      // A request that changes nothing returns the note and never conflicts.
      if (nextBody === note.body && nextDate === currentDate) return toHabitNote(note);
      if (body.expectedVersion !== undefined && body.expectedVersion !== note.version) {
        throw new HabitNoteError('VERSION_CONFLICT', 'The note changed meanwhile.', {
          currentVersion: note.version,
        });
      }
      if (nextDate !== currentDate) await this.checkDate(tx, userId, nextDate, now);
      const row = await tx.habitNote.update({
        where: { id: note.id },
        data: {
          body: nextBody,
          localDate: nextDate === null ? null : toDbDate(nextDate),
          version: { increment: 1 },
        },
      });
      return toHabitNote(row);
    });
  }

  async deleteNote(userId: string, habitId: string, noteId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.writableHabit(tx, userId, habitId);
      const note = await this.ownNote(tx, userId, habitId, noteId);
      await tx.habitNote.delete({ where: { id: note.id } });
    });
  }

  // ── Activity ──────────────────────────────────────────────────────────────────────────────────

  async activity(
    userId: string,
    habitId: string,
    query: HabitActivityQuery,
  ): Promise<Paginated<HabitActivityItem>> {
    const cursor =
      query.cursor === undefined ? undefined : decodeCursor(query.cursor, timeCursorSchema);
    const take = query.limit + 1;
    return this.prisma.$transaction(async (tx) => {
      const habit = await this.readableHabit(tx, userId, habitId);
      // Sequential: one connection per interactive transaction.
      const checkIns = await tx.habitCheckIn.findMany({
        where: { habitId, userId, changed: true, ...before(cursor) },
        orderBy: NEWEST_FIRST,
        take,
        select: { id: true, createdAt: true, localDate: true, action: true, value: true },
      });
      const changes = await tx.habitScheduleChange.findMany({
        where: { habitId, userId, ...before(cursor) },
        orderBy: NEWEST_FIRST,
        take,
        select: {
          id: true,
          createdAt: true,
          operation: true,
          effectiveFrom: true,
          isCorrection: true,
          reason: true,
        },
      });
      const notes = await tx.habitNote.findMany({
        where: { habitId, userId, ...before(cursor) },
        orderBy: NEWEST_FIRST,
        take,
        select: { id: true, createdAt: true, localDate: true, body: true },
      });
      const items: { sortAt: Date; item: HabitActivityItem }[] = [
        ...checkIns.map((r) => ({
          sortAt: r.createdAt,
          item: {
            kind: 'check_in' as const,
            id: r.id,
            at: r.createdAt.toISOString(),
            localDate: fromDbDate(r.localDate),
            action: r.action,
            value: r.value === null ? null : r.value.toNumber(),
          },
        })),
        ...changes.map((r) => ({
          sortAt: r.createdAt,
          item: {
            kind: 'schedule_change' as const,
            id: r.id,
            at: r.createdAt.toISOString(),
            operation: r.operation,
            effectiveFrom: fromDbDate(r.effectiveFrom),
            isCorrection: r.isCorrection,
            reason: r.reason,
          },
        })),
        ...notes.map((r) => ({
          sortAt: r.createdAt,
          item: {
            kind: 'note' as const,
            id: r.id,
            at: r.createdAt.toISOString(),
            localDate: r.localDate === null ? null : fromDbDate(r.localDate),
            body: r.body,
          },
        })),
      ];
      const created = { sortAt: habit.createdAt, id: habit.id };
      if (
        !cursor ||
        created.sortAt.getTime() < new Date(cursor.at).getTime() ||
        (created.sortAt.getTime() === new Date(cursor.at).getTime() && created.id < cursor.id)
      ) {
        items.push({
          sortAt: habit.createdAt,
          item: {
            kind: 'created',
            id: habit.id,
            at: habit.createdAt.toISOString(),
            startsOn: fromDbDate(habit.startsOn),
          },
        });
      }
      items.sort(
        (a, b) =>
          b.sortAt.getTime() - a.sortAt.getTime() ||
          (a.item.id < b.item.id ? 1 : a.item.id > b.item.id ? -1 : 0),
      );
      return paginate(
        items.slice(0, take).map((e) => e.item),
        query.limit,
        (last) => ({ at: last.at, id: last.id }),
      );
    });
  }

  // ── Helpers ───────────────────────────────────────────────────────────────────────────────────

  /** The habit (archived included, deleted not) or 404. */
  private async readableHabit(tx: DatabaseTransaction, userId: string, habitId: string) {
    if (!UUID.test(habitId) || !UUID.test(userId)) throw new HabitNotFoundError();
    const row = await tx.habit.findFirst({ where: { id: habitId, userId, deletedAt: null } });
    if (!row) throw new HabitNotFoundError();
    return row;
  }

  /** The habit locked for a note write; archived habits are read-only. */
  private async writableHabit(tx: DatabaseTransaction, userId: string, habitId: string) {
    if (!UUID.test(habitId) || !UUID.test(userId)) throw new HabitNotFoundError();
    const row = await lockHabitRow(tx, userId, habitId);
    if (!row) throw new HabitNotFoundError();
    if (row.archivedAt !== null) {
      throw new HabitNoteError('HABIT_ARCHIVED', 'The habit is archived: restore it first.');
    }
    return row;
  }

  private async ownNote(tx: DatabaseTransaction, userId: string, habitId: string, noteId: string) {
    if (!UUID.test(noteId)) throw new HabitNoteNotFoundError();
    const note = await tx.habitNote.findFirst({ where: { id: noteId, habitId, userId } });
    if (!note) throw new HabitNoteNotFoundError();
    return note;
  }

  /** A note's day must not be after the user's today (profile time zone). */
  private async checkDate(
    tx: DatabaseTransaction,
    userId: string,
    localDate: string | null,
    now: Date,
  ): Promise<void> {
    if (localDate === null) return;
    const { today } = await readScheduleContext(tx, userId, now);
    if (localDate > today) {
      throw new HabitNoteError('DATE_IN_FUTURE', 'A note cannot be about a day after your today.', {
        today,
      });
    }
  }
}
