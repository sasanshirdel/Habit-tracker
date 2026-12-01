import { Injectable } from '@nestjs/common';
import { localDateAt } from '@habit/habit-engine';
import {
  CAPTURE_LIMITS,
  type Capture,
  type CaptureConversion,
  type CaptureList,
  type CaptureStatus,
} from '@habit/shared-types';
import {
  splitCaptureForTask,
  taskCreateSchema,
  type CaptureConvertRequest,
  type CaptureCreateRequest,
  type CaptureListQuery,
  type CaptureUpdateRequest,
} from '@habit/shared-validation';
import { z } from 'zod';
import { decodeCursor, paginate } from '../../common/pagination/pagination.js';
import { validationFailed } from '../../common/validation/zod-validation.pipe.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { createJournalEntryWithin } from '../journal/index.js';
import { TaskService } from '../tasks/index.js';

/** Not one of the user's captures — missing and someone else's look the same. */
export class CaptureNotFoundError extends Error {
  override readonly name = 'CaptureNotFoundError';
  constructor() {
    super('capture not found');
  }
}

export type CaptureWriteErrorCode = 'VERSION_CONFLICT' | 'CONFLICT';
export type CaptureConflictReason = 'not_in_inbox' | 'not_discarded' | 'inbox_limit';

/** Why a capture write was refused; the HTTP layer maps each to 409. Never echoes the text. */
export class CaptureWriteError extends Error {
  override readonly name = 'CaptureWriteError';
  constructor(
    readonly code: CaptureWriteErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type CaptureRow = Prisma.CaptureGetPayload<object>;

export function toCapture(row: CaptureRow): Capture {
  return {
    id: row.id,
    text: row.text,
    status: row.status,
    convertedKind: row.convertedKind,
    convertedId: row.convertedId,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const versionConflict = (currentVersion: number) =>
  new CaptureWriteError('VERSION_CONFLICT', 'The capture changed since it was read', {
    currentVersion,
  });
const wrongStatus = (reason: 'not_in_inbox' | 'not_discarded', status: CaptureStatus) =>
  new CaptureWriteError(
    'CONFLICT',
    reason === 'not_in_inbox' ? 'The capture is not in the inbox' : 'The capture is not discarded',
    { reason, status },
  );

/** The keyset cursor of the list: the last capture's creation instant and id. */
const cursorSchema = z.strictObject({ c: z.iso.datetime(), i: z.uuid() });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Locks one of the user's captures (`FOR UPDATE`) and reads it. */
async function lockCapture(
  tx: DatabaseTransaction,
  userId: string,
  id: string,
): Promise<CaptureRow> {
  if (!UUID.test(id)) throw new CaptureNotFoundError();
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM captures
    WHERE id = ${id.toLowerCase()}::uuid AND user_id = ${userId}::uuid
    FOR UPDATE`;
  if (!locked[0]) throw new CaptureNotFoundError();
  return tx.capture.findUniqueOrThrow({ where: { id: locked[0].id } });
}

function checkVersion(row: CaptureRow, expectedVersion: number | undefined): void {
  if (expectedVersion !== undefined && expectedVersion !== row.version) {
    throw versionConflict(row.version);
  }
}

/**
 * Quick capture (backlog P5-04, ADR-0052): a private inbox of short notes, captured in one request
 * and triaged later. Converting creates a task (`TaskService.createWithin`) or a journal entry
 * (`createJournalEntryWithin`, normalised search text included) in the same transaction that
 * marks the capture converted, so a capture never becomes two things. Owner-scoped everywhere;
 * nothing here logs capture text.
 */
@Injectable()
export class CaptureService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tasks: TaskService,
  ) {}

  async list(userId: string, query: CaptureListQuery): Promise<CaptureList> {
    const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor, cursorSchema);
    const after: Prisma.CaptureWhereInput =
      cursor === null
        ? {}
        : {
            OR: [
              { createdAt: { lt: new Date(cursor.c) } },
              { createdAt: new Date(cursor.c), id: { lt: cursor.i } },
            ],
          };
    const [rows, inboxCount] = await Promise.all([
      this.prisma.capture.findMany({
        where: { userId, status: query.status, ...after },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
      }),
      this.prisma.capture.count({ where: { userId, status: 'inbox' } }),
    ]);
    const page = paginate(rows, query.limit, (last) => ({
      c: last.createdAt.toISOString(),
      i: last.id,
    }));
    return { data: page.data.map(toCapture), page: page.page, inboxCount };
  }

  async get(userId: string, id: string): Promise<Capture> {
    if (!UUID.test(id)) throw new CaptureNotFoundError();
    const row = await this.prisma.capture.findFirst({ where: { id: id.toLowerCase(), userId } });
    if (!row) throw new CaptureNotFoundError();
    return toCapture(row);
  }

  /** Saves a capture to the inbox (at most `CAPTURE_LIMITS.inboxMax` waiting at once). */
  async create(userId: string, request: CaptureCreateRequest): Promise<Capture> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`captures:${userId}`}))`;
      const waiting = await tx.capture.count({ where: { userId, status: 'inbox' } });
      if (waiting >= CAPTURE_LIMITS.inboxMax) {
        throw new CaptureWriteError(
          'CONFLICT',
          `The inbox holds at most ${CAPTURE_LIMITS.inboxMax} captures.`,
          { reason: 'inbox_limit', limit: CAPTURE_LIMITS.inboxMax },
        );
      }
      return toCapture(await tx.capture.create({ data: { userId, text: request.text } }));
    });
  }

  /** Edits the text of a capture in the inbox; the same text keeps the version. */
  async update(userId: string, id: string, request: CaptureUpdateRequest): Promise<Capture> {
    return this.prisma.$transaction(async (tx) => {
      const row = await lockCapture(tx, userId, id);
      checkVersion(row, request.expectedVersion);
      if (row.status !== 'inbox') throw wrongStatus('not_in_inbox', row.status);
      if (row.text === request.text) return toCapture(row);
      return toCapture(
        await tx.capture.update({
          where: { id: row.id },
          data: { text: request.text, version: { increment: 1 } },
        }),
      );
    });
  }

  /**
   * Turns a capture in the inbox into a task (title = first line, notes = the rest, optional due
   * date and priority) or a journal entry (entry date = the capture's local date in the profile
   * time zone unless overridden, body = the text), then marks it converted — all in one
   * transaction.
   */
  async convert(
    userId: string,
    id: string,
    request: CaptureConvertRequest,
    options: { now?: Date } = {},
  ): Promise<CaptureConversion> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      const row = await lockCapture(tx, userId, id);
      checkVersion(row, request.expectedVersion);
      if (row.status !== 'inbox') throw wrongStatus('not_in_inbox', row.status);
      let targetId: string;
      let entryDate: string | null = null;
      if (request.kind === 'task') {
        const { title, notes } = splitCaptureForTask(row.text);
        const parsed = taskCreateSchema.safeParse({
          title,
          notes,
          ...(request.overrides.dueDate === undefined
            ? {}
            : { dueDate: request.overrides.dueDate }),
          ...(request.overrides.priority === undefined
            ? {}
            : { priority: request.overrides.priority }),
        });
        if (!parsed.success) {
          throw validationFailed(
            parsed.error.issues.map((issue) => ({
              field: 'body.text',
              code: issue.code,
              message: issue.message,
            })),
          );
        }
        targetId = (await this.tasks.createWithin(tx, userId, parsed.data, now)).id;
      } else {
        const prefs = await tx.userPreference.findUnique({
          where: { userId },
          select: { timezone: true },
        });
        entryDate =
          request.overrides.entryDate ?? localDateAt(row.createdAt, prefs?.timezone ?? 'UTC');
        const entry = await createJournalEntryWithin(tx, userId, {
          entryDate,
          title: null,
          body: row.text,
          mood: null,
          tags: [],
        });
        targetId = entry.id;
      }
      const updated = await tx.capture.update({
        where: { id: row.id },
        data: {
          status: 'converted',
          convertedKind: request.kind,
          convertedId: targetId,
          version: { increment: 1 },
        },
      });
      return { capture: toCapture(updated), kind: request.kind, targetId, entryDate };
    });
  }

  /** Moves a capture out of the inbox (kept, restorable — the undo of the web toast). */
  async discard(userId: string, id: string, expectedVersion?: number): Promise<Capture> {
    return this.setStatus(userId, id, expectedVersion, 'inbox', 'discarded');
  }

  /** Puts a discarded capture back in the inbox. */
  async restore(userId: string, id: string, expectedVersion?: number): Promise<Capture> {
    return this.setStatus(userId, id, expectedVersion, 'discarded', 'inbox');
  }

  /** Deletes a capture for good (any status; what it became stays). */
  async remove(userId: string, id: string, expectedVersion?: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await lockCapture(tx, userId, id);
      checkVersion(row, expectedVersion);
      await tx.capture.delete({ where: { id: row.id } });
    });
  }

  private async setStatus(
    userId: string,
    id: string,
    expectedVersion: number | undefined,
    from: 'inbox' | 'discarded',
    to: 'inbox' | 'discarded',
  ): Promise<Capture> {
    return this.prisma.$transaction(async (tx) => {
      if (to === 'inbox') {
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`captures:${userId}`}))`;
      }
      const row = await lockCapture(tx, userId, id);
      checkVersion(row, expectedVersion);
      if (row.status !== from) {
        throw wrongStatus(from === 'inbox' ? 'not_in_inbox' : 'not_discarded', row.status);
      }
      if (to === 'inbox') {
        const waiting = await tx.capture.count({ where: { userId, status: 'inbox' } });
        if (waiting >= CAPTURE_LIMITS.inboxMax) {
          throw new CaptureWriteError(
            'CONFLICT',
            `The inbox holds at most ${CAPTURE_LIMITS.inboxMax} captures.`,
            { reason: 'inbox_limit', limit: CAPTURE_LIMITS.inboxMax },
          );
        }
      }
      return toCapture(
        await tx.capture.update({
          where: { id: row.id },
          data: { status: to, version: { increment: 1 } },
        }),
      );
    });
  }
}
