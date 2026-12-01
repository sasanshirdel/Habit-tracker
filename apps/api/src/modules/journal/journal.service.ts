import { Injectable } from '@nestjs/common';
import {
  buildSearchText,
  highlightRanges,
  queryTokens,
  searchSnippet,
  toPrefixTsQuery,
} from '@habit/habit-engine';
import {
  JOURNAL_LIMITS,
  type JournalCalendar,
  type JournalEntry,
  type JournalEntryList,
  type JournalEntrySummary,
  type JournalTag,
  type JournalTagList,
} from '@habit/shared-types';
import {
  journalTagKey,
  type JournalCalendarQuery,
  type JournalEntryCreateRequest,
  type JournalEntryListQuery,
  type JournalEntryUpdateRequest,
  type JournalTagRenameRequest,
} from '@habit/shared-validation';
import { z } from 'zod';
import { decodeCursor, paginate } from '../../common/pagination/pagination.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import { fromDbDate, toDbDate } from '../habits/index.js';

/** Not one of the user's entries (or tags) — missing and someone else's look the same. */
export class JournalNotFoundError extends Error {
  override readonly name = 'JournalNotFoundError';
  constructor(readonly what: 'entry' | 'tag' = 'entry') {
    super(`journal ${what} not found`);
  }
}

export type JournalWriteErrorCode = 'VERSION_CONFLICT' | 'CONFLICT' | 'TAG_NAME_TAKEN';

/** Why a journal write was refused; the HTTP layer maps each to an error code (409). */
export class JournalWriteError extends Error {
  override readonly name = 'JournalWriteError';
  constructor(
    readonly code: JournalWriteErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const UNIQUE_VIOLATION = 'P2002';
const isPrismaError = (error: unknown, code: string) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;

const versionConflict = (currentVersion: number) =>
  new JournalWriteError('VERSION_CONFLICT', 'The entry changed since it was read', {
    currentVersion,
  });
const tagNameTaken = () =>
  new JournalWriteError('TAG_NAME_TAKEN', 'You already have a tag with this name');

export const ENTRY_INCLUDE = {
  tags: { include: { tag: { select: { id: true, name: true, nameKey: true } } } },
} satisfies Prisma.JournalEntryInclude;
type EntryRow = Prisma.JournalEntryGetPayload<{ include: typeof ENTRY_INCLUDE }>;

function tagRefs(row: EntryRow) {
  return row.tags
    .map((link) => link.tag)
    .sort((a, b) => (a.nameKey < b.nameKey ? -1 : a.nameKey > b.nameKey ? 1 : a.id < b.id ? -1 : 1))
    .map((tag) => ({ id: tag.id, name: tag.name }));
}

export function toJournalEntry(row: EntryRow): JournalEntry {
  return {
    id: row.id,
    entryDate: fromDbDate(row.entryDate),
    title: row.title,
    body: row.body,
    mood: row.mood,
    tags: tagRefs(row),
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toSummary(row: EntryRow, tokens: readonly string[]): JournalEntrySummary {
  const { body, ...entry } = toJournalEntry(row);
  return {
    ...entry,
    snippet: searchSnippet(body, tokens),
    titleRanges: entry.title ? highlightRanges(entry.title, tokens) : [],
    bodyLength: body.length,
  };
}

function toJournalTag(tag: { id: string; name: string; createdAt: Date }, entryCount: number) {
  return { id: tag.id, name: tag.name, entryCount, createdAt: tag.createdAt.toISOString() };
}

/** The keyset cursor of the entry list: the last entry's date, creation instant and id. */
const cursorSchema = z.strictObject({ d: z.iso.date(), c: z.iso.datetime(), i: z.uuid() });

/** The search expression; it must match the GIN index `journal_entries_search_idx` exactly. */
const SEARCH_VECTOR = Prisma.sql`array_to_tsvector(array_remove(string_to_array(e.search_text, ' '), ''))`;

/** Finds or creates the user's tags for `names` (case-insensitive), within the per-user cap. */
async function resolveTags(
  tx: DatabaseTransaction,
  userId: string,
  names: readonly string[],
): Promise<string[]> {
  if (names.length === 0) return [];
  const wanted = names.map((name) => ({ name, nameKey: journalTagKey(name) }));
  const keys = wanted.map((w) => w.nameKey);
  const existing = await tx.journalTag.findMany({
    where: { userId, nameKey: { in: keys } },
    select: { nameKey: true },
  });
  const missing = wanted.filter((w) => !existing.some((e) => e.nameKey === w.nameKey));
  if (missing.length > 0) {
    const count = await tx.journalTag.count({ where: { userId } });
    if (count + missing.length > JOURNAL_LIMITS.tagsPerUserMax) {
      throw new JournalWriteError(
        'CONFLICT',
        `A user keeps at most ${JOURNAL_LIMITS.tagsPerUserMax} journal tags.`,
        { reason: 'tag_limit', limit: JOURNAL_LIMITS.tagsPerUserMax },
      );
    }
    await tx.journalTag.createMany({
      data: missing.map((m) => ({ userId, name: m.name, nameKey: m.nameKey })),
      skipDuplicates: true, // a concurrent request created it: reuse
    });
  }
  const all = await tx.journalTag.findMany({
    where: { userId, nameKey: { in: keys } },
    select: { id: true },
  });
  return all.map((t) => t.id);
}

async function setTags(
  tx: DatabaseTransaction,
  userId: string,
  entryId: string,
  tagIds: readonly string[],
): Promise<void> {
  await tx.journalEntryTag.deleteMany({ where: { entryId, tagId: { notIn: [...tagIds] } } });
  if (tagIds.length > 0) {
    await tx.journalEntryTag.createMany({
      data: tagIds.map((tagId) => ({ entryId, tagId, userId })),
      skipDuplicates: true,
    });
  }
}

/** Locks one of the user's entries (`FOR UPDATE`) and reads it. */
async function lockEntry(tx: DatabaseTransaction, userId: string, id: string): Promise<EntryRow> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM journal_entries
    WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
    FOR UPDATE`;
  if (!locked[0]) throw new JournalNotFoundError();
  return tx.journalEntry.findUniqueOrThrow({ where: { id: locked[0].id }, include: ENTRY_INCLUDE });
}

/**
 * Creates an entry inside the caller's transaction, with the normalised `search_text` (ADR-0051).
 * Write-only: it is exported (through the module's index) so a quick capture can become an entry
 * in the same transaction that marks it converted (P5-04, ADR-0052); it reads no other entry.
 */
export async function createJournalEntryWithin(
  tx: DatabaseTransaction,
  userId: string,
  request: JournalEntryCreateRequest,
): Promise<JournalEntry> {
  const tagIds = await resolveTags(tx, userId, request.tags);
  const row = await tx.journalEntry.create({
    data: {
      userId,
      entryDate: toDbDate(request.entryDate),
      title: request.title,
      body: request.body,
      mood: request.mood,
      searchText: buildSearchText(request.title, request.body),
    },
  });
  await setTags(tx, userId, row.id, tagIds);
  return toJournalEntry(
    await tx.journalEntry.findUniqueOrThrow({ where: { id: row.id }, include: ENTRY_INCLUDE }),
  );
}

/**
 * The journal (backlog P5-03, ADR-0051): entries (several per local date) with tags, a mood and a
 * version; Persian-aware prefix search over the app-normalised `search_text`; per-day counts for
 * the calendar; the user's journal tags. Owner-scoped everywhere: another user's entry or tag is
 * indistinguishable from a missing one. Edits need `expectedVersion` (409 `VERSION_CONFLICT`), so a
 * stale offline client never overwrites a newer entry. Nothing here logs entry content.
 */
@Injectable()
export class JournalService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string, query: JournalEntryListQuery): Promise<JournalEntryList> {
    const tokens = query.q === undefined ? [] : queryTokens(query.q);
    const tsQuery = toPrefixTsQuery(tokens);
    const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor, cursorSchema);
    const where: Prisma.Sql[] = [Prisma.sql`e.user_id = ${userId}::uuid`];
    if (query.from !== undefined) where.push(Prisma.sql`e.entry_date >= ${query.from}::date`);
    if (query.to !== undefined) where.push(Prisma.sql`e.entry_date <= ${query.to}::date`);
    if (query.mood !== undefined) where.push(Prisma.sql`e.mood = ${query.mood}`);
    if (query.tag !== undefined) {
      where.push(Prisma.sql`EXISTS (
        SELECT 1 FROM journal_entry_tags t
        WHERE t.entry_id = e.id AND t.user_id = e.user_id AND t.tag_id = ${query.tag.toLowerCase()}::uuid)`);
    }
    if (tsQuery !== null) where.push(Prisma.sql`${SEARCH_VECTOR} @@ ${tsQuery}::tsquery`);
    if (cursor !== null) {
      where.push(
        Prisma.sql`(e.entry_date, e.created_at, e.id) < (${cursor.d}::date, ${cursor.c}::timestamptz, ${cursor.i}::uuid)`,
      );
    }
    const ids = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT e.id FROM journal_entries e
      WHERE ${Prisma.join(where, ' AND ')}
      ORDER BY e.entry_date DESC, e.created_at DESC, e.id DESC
      LIMIT ${query.limit + 1}`;
    const rows = await this.prisma.journalEntry.findMany({
      where: { userId, id: { in: ids.map((r) => r.id) } },
      include: ENTRY_INCLUDE,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered = ids.map((r) => byId.get(r.id)).filter((r): r is EntryRow => r !== undefined);
    const page = paginate(ordered, query.limit, (last) => ({
      d: fromDbDate(last.entryDate),
      c: last.createdAt.toISOString(),
      i: last.id,
    }));
    return { data: page.data.map((row) => toSummary(row, tokens)), page: page.page };
  }

  async calendar(userId: string, query: JournalCalendarQuery): Promise<JournalCalendar> {
    const rows = await this.prisma.$queryRaw<{ date: string; count: number }[]>`
      SELECT to_char(entry_date, 'YYYY-MM-DD') AS date, count(*)::int AS count
      FROM journal_entries
      WHERE user_id = ${userId}::uuid
        AND entry_date BETWEEN ${query.from}::date AND ${query.to}::date
      GROUP BY entry_date
      ORDER BY entry_date`;
    return { from: query.from, to: query.to, days: rows.map((r) => ({ ...r })) };
  }

  async get(userId: string, id: string): Promise<JournalEntry> {
    const row = await this.prisma.journalEntry.findFirst({
      where: { id: id.toLowerCase(), userId },
      include: ENTRY_INCLUDE,
    });
    if (!row) throw new JournalNotFoundError();
    return toJournalEntry(row);
  }

  async create(userId: string, request: JournalEntryCreateRequest): Promise<JournalEntry> {
    return this.prisma.$transaction((tx) => createJournalEntryWithin(tx, userId, request));
  }

  async update(
    userId: string,
    id: string,
    request: JournalEntryUpdateRequest,
  ): Promise<JournalEntry> {
    return this.prisma.$transaction(async (tx) => {
      const row = await lockEntry(tx, userId, id.toLowerCase());
      if (request.expectedVersion !== row.version) throw versionConflict(row.version);
      const data: Prisma.JournalEntryUpdateInput = {};
      if (request.entryDate !== undefined && request.entryDate !== fromDbDate(row.entryDate)) {
        data.entryDate = toDbDate(request.entryDate);
      }
      if (request.title !== undefined && request.title !== row.title) data.title = request.title;
      if (request.body !== undefined && request.body !== row.body) data.body = request.body;
      if (request.mood !== undefined && request.mood !== row.mood) data.mood = request.mood;
      const currentKeys = row.tags.map((l) => l.tag.nameKey).sort();
      const nextKeys = request.tags?.map(journalTagKey).sort();
      const tagsChanged =
        nextKeys !== undefined &&
        (nextKeys.length !== currentKeys.length || nextKeys.some((k, i) => k !== currentKeys[i]));
      if (Object.keys(data).length === 0 && !tagsChanged) return toJournalEntry(row);
      if (data.title !== undefined || data.body !== undefined) {
        data.searchText = buildSearchText(
          request.title !== undefined ? request.title : row.title,
          request.body ?? row.body,
        );
      }
      if (tagsChanged)
        await setTags(tx, userId, row.id, await resolveTags(tx, userId, request.tags!));
      await tx.journalEntry.update({
        where: { id: row.id },
        data: { ...data, version: { increment: 1 } },
      });
      return toJournalEntry(
        await tx.journalEntry.findUniqueOrThrow({ where: { id: row.id }, include: ENTRY_INCLUDE }),
      );
    });
  }

  /** Deletes an entry for good (its tags stay); `expectedVersion` refuses a stale delete. */
  async remove(userId: string, id: string, expectedVersion?: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await lockEntry(tx, userId, id.toLowerCase());
      if (expectedVersion !== undefined && expectedVersion !== row.version) {
        throw versionConflict(row.version);
      }
      await tx.journalEntry.delete({ where: { id: row.id } });
    });
  }

  /** Every journal tag of the user, by name, with how many entries carry it. */
  async listTags(userId: string): Promise<JournalTagList> {
    const tags = await this.prisma.journalTag.findMany({
      where: { userId },
      orderBy: [{ nameKey: 'asc' }, { id: 'asc' }],
      include: { _count: { select: { entries: true } } },
    });
    return { data: tags.map((t) => toJournalTag(t, t._count.entries)) };
  }

  /** Renames a tag (it stays on its entries); a name another tag has → `TAG_NAME_TAKEN`. */
  async renameTag(
    userId: string,
    tagId: string,
    request: JournalTagRenameRequest,
  ): Promise<JournalTag> {
    const id = tagId.toLowerCase();
    try {
      return await this.prisma.$transaction(async (tx) => {
        const tag = await tx.journalTag.findFirst({ where: { id, userId } });
        if (!tag) throw new JournalNotFoundError('tag');
        const nameKey = journalTagKey(request.name);
        if (nameKey !== tag.nameKey) {
          const taken = await tx.journalTag.count({ where: { userId, nameKey } });
          if (taken > 0) throw tagNameTaken();
        }
        const updated =
          request.name === tag.name
            ? tag
            : await tx.journalTag.update({ where: { id }, data: { name: request.name, nameKey } });
        const count = await tx.journalEntryTag.count({ where: { tagId: id } });
        return toJournalTag(updated, count);
      });
    } catch (error) {
      if (isPrismaError(error, UNIQUE_VIOLATION)) throw tagNameTaken();
      throw error;
    }
  }

  /** Deletes a tag and removes it from every entry (entry versions do not change). */
  async deleteTag(userId: string, tagId: string): Promise<void> {
    const { count } = await this.prisma.journalTag.deleteMany({
      where: { id: tagId.toLowerCase(), userId },
    });
    if (count === 0) throw new JournalNotFoundError('tag');
  }
}
