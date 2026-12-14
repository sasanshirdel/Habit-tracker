import { HttpStatus, Injectable } from '@nestjs/common';
import type { ContentDraft } from '@habit/shared-validation';
import { ApiException } from '../../common/errors/api-exception.js';
import { PrismaService } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { ContentService } from '../content/index.js';
import type { AdminAuditAction, AdminAuditPayload } from './admin-audit.js';
import { AdminAuditService } from './admin-audit.service.js';
import {
  contentAuditState,
  entrySummary,
  entryView,
  nextVersion,
  sortSummaries,
  versionWith,
  type ContentEntryRow,
} from './admin-content.policy.js';
import type {
  AdminContentCreateInput,
  AdminContentDiscardInput,
  AdminContentDraftInput,
  AdminContentEntrySummary,
  AdminContentEntryView,
  AdminContentPublishInput,
  AdminContentUnpublishInput,
  AdminContentWriteResponse,
} from './admin-content.schemas.js';

type Tx = Prisma.TransactionClient;

/** Serialises every content write (one advisory lock, transaction-scoped). */
const CONTENT_LOCK_NAME = 'habit:help-content';

export interface ContentActor {
  readonly adminId: string;
  readonly sessionId: string;
  readonly role: string;
}

const VERSION_SELECT = {
  version: true,
  status: true,
  titleEn: true,
  titleFa: true,
  bodyEn: true,
  bodyFa: true,
  sortOrder: true,
  createdAt: true,
  updatedAt: true,
  publishedAt: true,
} as const;

const ENTRY_SELECT = {
  id: true,
  kind: true,
  slug: true,
  createdAt: true,
  updatedAt: true,
  versions: { select: VERSION_SELECT },
} as const;

/** What a locked write did: the entry it touched, and whether this call changed anything. */
interface WriteOutcome {
  readonly entryId: string;
  readonly changed: boolean;
  /** A published change: drop the customer cache after the commit. */
  readonly published: boolean;
}

/**
 * Help content administration (backlog P10-10 part 1, ADR-0097). The controller has checked the
 * permission: `content.read` for reads, `content.write` for drafts, `content.publish` for
 * publish / rollback / unpublish (Content Admin, Super Admin, Owner).
 *
 * - **Versioning**: each entry has at most one `draft` (edited in place) and one `published`
 *   version; publishing archives the previous published version; rollback re-publishes an
 *   archived version unchanged; unpublish archives the published version. Published and archived
 *   text is never edited, so every version customers ever saw stays readable here.
 * - **Every write** runs under one advisory lock in one transaction with its audit record
 *   (`admin.content.*`, before / after = published and draft versions with their English titles);
 *   a retry with the same `requestKey` finds its success record and answers `changed: false`
 *   with no second record. Refusals (stale draft version, slug taken, nothing to publish) are
 *   audited `refused` best-effort.
 * - **Customers** see a published change on their next request: the shared help-content cache is
 *   deleted after the commit (`ContentService.invalidate`).
 * - **No user data**: content tables hold no user id; nothing here reads customer records.
 */
@Injectable()
export class AdminContentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AdminAuditService,
    private readonly content: ContentService,
  ) {}

  // ── Reads ───────────────────────────────────────────────────────────────────────────────────

  async list(): Promise<AdminContentEntrySummary[]> {
    const rows = await this.prisma.contentEntry.findMany({ select: ENTRY_SELECT });
    return sortSummaries(rows.map(entrySummary));
  }

  async entry(id: string): Promise<AdminContentEntryView> {
    const row = await this.prisma.contentEntry.findUnique({ where: { id }, select: ENTRY_SELECT });
    if (!row) throw notFound();
    return entryView(row);
  }

  // ── Writes ──────────────────────────────────────────────────────────────────────────────────

  async create(
    actor: ContentActor,
    input: AdminContentCreateInput,
  ): Promise<AdminContentWriteResponse> {
    const taken = { value: false };
    const outcome = await this.locked(
      'admin.content.entry_created',
      input.requestKey,
      async (tx) => {
        const existing = await tx.contentEntry.findUnique({
          where: { kind_slug: { kind: input.kind, slug: input.slug } },
          select: { id: true },
        });
        if (existing) {
          taken.value = true;
          return null;
        }
        const entry = await tx.contentEntry.create({
          data: { kind: input.kind, slug: input.slug },
          select: { id: true },
        });
        await tx.contentVersion.create({
          data: { entryId: entry.id, version: 1, status: 'draft', ...draftData(input.draft) },
          select: { id: true },
        });
        const after = await this.load(tx, entry.id);
        await this.audit(tx, 'admin.content.entry_created', actor, entry.id, {
          details: {
            kind: input.kind,
            slug: input.slug,
            attemptId: input.requestKey,
            changed: true,
          },
          before: contentAuditState(null),
          after: contentAuditState(after),
        });
        return { entryId: entry.id, changed: true, published: false };
      },
    );
    if (taken.value) {
      await this.refused(
        'admin.content.entry_created',
        actor,
        null,
        'slug_taken',
        input.requestKey,
        {
          kind: input.kind,
          slug: input.slug,
        },
      );
      throw new ApiException(
        HttpStatus.CONFLICT,
        'CONFLICT',
        'An entry of this kind already uses this slug.',
      );
    }
    return this.respond(outcome);
  }

  async saveDraft(
    actor: ContentActor,
    id: string,
    input: AdminContentDraftInput,
  ): Promise<AdminContentWriteResponse> {
    const outcome = await this.locked('admin.content.draft_saved', input.requestKey, async (tx) => {
      const before = await this.load(tx, id);
      const draft = versionWith(before, 'draft');
      if (draft) {
        await tx.contentVersion.update({
          where: { entryId_version: { entryId: id, version: draft.version } },
          data: draftData(input.draft),
          select: { id: true },
        });
      } else {
        await tx.contentVersion.create({
          data: {
            entryId: id,
            version: nextVersion(before),
            status: 'draft',
            ...draftData(input.draft),
          },
          select: { id: true },
        });
      }
      await touch(tx, id);
      const after = await this.load(tx, id);
      await this.audit(tx, 'admin.content.draft_saved', actor, id, {
        details: { attemptId: input.requestKey, changed: true },
        before: contentAuditState(before),
        after: contentAuditState(after),
      });
      return { entryId: id, changed: true, published: false };
    });
    return this.respond(outcome);
  }

  async discardDraft(
    actor: ContentActor,
    id: string,
    input: AdminContentDiscardInput,
  ): Promise<AdminContentWriteResponse> {
    const state: { refusal: string | null } = { refusal: null };
    const outcome = await this.locked(
      'admin.content.draft_discarded',
      input.requestKey,
      async (tx) => {
        const before = await this.load(tx, id);
        const draft = versionWith(before, 'draft');
        if (!draft) {
          state.refusal = 'no_draft';
          return null;
        }
        await tx.contentVersion.delete({
          where: { entryId_version: { entryId: id, version: draft.version } },
          select: { id: true },
        });
        await touch(tx, id);
        const after = await this.load(tx, id);
        await this.audit(tx, 'admin.content.draft_discarded', actor, id, {
          details: { attemptId: input.requestKey, changed: true, discardedVersion: draft.version },
          before: contentAuditState(before),
          after: contentAuditState(after),
        });
        return { entryId: id, changed: true, published: false };
      },
    );
    const refusal = state.refusal;
    if (refusal) {
      await this.refused('admin.content.draft_discarded', actor, id, refusal, input.requestKey);
      throw conflict('The entry has no draft.');
    }
    return this.respond(outcome);
  }

  async publish(
    actor: ContentActor,
    id: string,
    input: AdminContentPublishInput,
  ): Promise<AdminContentWriteResponse> {
    const state: { refusal: string | null } = { refusal: null };
    const outcome = await this.locked('admin.content.published', input.requestKey, async (tx) => {
      const before = await this.load(tx, id);
      const draft = versionWith(before, 'draft');
      if (!draft || draft.version !== input.version) {
        state.refusal = draft ? 'draft_version_mismatch' : 'no_draft';
        return null;
      }
      await this.archivePublished(tx, before);
      await tx.contentVersion.update({
        where: { entryId_version: { entryId: id, version: draft.version } },
        data: { status: 'published', publishedAt: new Date() },
        select: { id: true },
      });
      await touch(tx, id);
      const after = await this.load(tx, id);
      await this.audit(tx, 'admin.content.published', actor, id, {
        details: {
          attemptId: input.requestKey,
          reason: input.reason,
          version: draft.version,
          changed: true,
        },
        before: contentAuditState(before),
        after: contentAuditState(after),
      });
      return { entryId: id, changed: true, published: true };
    });
    const refusal = state.refusal;
    if (refusal) {
      await this.refused('admin.content.published', actor, id, refusal, input.requestKey, {
        reason: input.reason,
        version: input.version,
      });
      throw conflict(
        refusal === 'no_draft'
          ? 'The entry has no draft to publish.'
          : 'The draft changed since you previewed it; review it again.',
      );
    }
    return this.respond(outcome);
  }

  async rollback(
    actor: ContentActor,
    id: string,
    input: AdminContentPublishInput,
  ): Promise<AdminContentWriteResponse> {
    const state: { refusal: 'version_not_found' | 'not_archived' | null } = { refusal: null };
    const outcome = await this.locked('admin.content.rolled_back', input.requestKey, async (tx) => {
      const before = await this.load(tx, id);
      const target = before.versions.find((v) => v.version === input.version);
      if (!target) {
        state.refusal = 'version_not_found';
        return null;
      }
      if (target.status !== 'archived') {
        state.refusal = 'not_archived';
        return null;
      }
      await this.archivePublished(tx, before);
      await tx.contentVersion.update({
        where: { entryId_version: { entryId: id, version: target.version } },
        data: { status: 'published', publishedAt: new Date() },
        select: { id: true },
      });
      await touch(tx, id);
      const after = await this.load(tx, id);
      await this.audit(tx, 'admin.content.rolled_back', actor, id, {
        details: {
          attemptId: input.requestKey,
          reason: input.reason,
          version: target.version,
          changed: true,
        },
        before: contentAuditState(before),
        after: contentAuditState(after),
      });
      return { entryId: id, changed: true, published: true };
    });
    const refusal = state.refusal;
    if (refusal) {
      await this.refused('admin.content.rolled_back', actor, id, refusal, input.requestKey, {
        reason: input.reason,
        version: input.version,
      });
      if (refusal === 'version_not_found') throw notFound('No such version of this entry.');
      throw conflict('Only an earlier (archived) version can be rolled back to.');
    }
    return this.respond(outcome);
  }

  async unpublish(
    actor: ContentActor,
    id: string,
    input: AdminContentUnpublishInput,
  ): Promise<AdminContentWriteResponse> {
    const state: { refusal: string | null } = { refusal: null };
    const outcome = await this.locked('admin.content.unpublished', input.requestKey, async (tx) => {
      const before = await this.load(tx, id);
      if (!versionWith(before, 'published')) {
        state.refusal = 'not_published';
        return null;
      }
      await this.archivePublished(tx, before);
      await touch(tx, id);
      const after = await this.load(tx, id);
      await this.audit(tx, 'admin.content.unpublished', actor, id, {
        details: { attemptId: input.requestKey, reason: input.reason, changed: true },
        before: contentAuditState(before),
        after: contentAuditState(after),
      });
      return { entryId: id, changed: true, published: true };
    });
    const refusal = state.refusal;
    if (refusal) {
      await this.refused('admin.content.unpublished', actor, id, refusal, input.requestKey, {
        reason: input.reason,
      });
      throw conflict('The entry is not published.');
    }
    return this.respond(outcome);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Runs `work` under the content lock in one transaction, unless `requestKey` already wrote its
   * success record for `action` — then answers that entry with `changed: false`. `work` returns
   * `null` to refuse (the caller audits and throws after the rollback-free transaction ends).
   */
  private async locked(
    action: AdminAuditAction,
    requestKey: string,
    work: (tx: Tx) => Promise<WriteOutcome | null>,
  ): Promise<WriteOutcome | null> {
    const outcome = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${CONTENT_LOCK_NAME}, 0))`;
      const replayed = await tx.$queryRaw<{ target_id: string | null }[]>`
        SELECT target_id FROM admin_audit_events
         WHERE action = ${action} AND outcome = 'success' AND details ->> 'attemptId' = ${requestKey}
         ORDER BY seq LIMIT 1`;
      const target = replayed[0]?.target_id;
      if (target) return { entryId: target, changed: false, published: false };
      return work(tx);
    });
    if (outcome?.published) await this.content.invalidate();
    return outcome;
  }

  private async respond(outcome: WriteOutcome | null): Promise<AdminContentWriteResponse> {
    if (!outcome) throw notFound();
    return { changed: outcome.changed, entry: await this.entry(outcome.entryId) };
  }

  /** The entry with its versions, inside the transaction; 404 when it does not exist. */
  private async load(tx: Tx, id: string): Promise<ContentEntryRow> {
    const row = await tx.contentEntry.findUnique({ where: { id }, select: ENTRY_SELECT });
    if (!row) throw notFound();
    return row;
  }

  private async archivePublished(tx: Tx, entry: ContentEntryRow & { id: string }): Promise<void> {
    const published = versionWith(entry, 'published');
    if (!published) return;
    await tx.contentVersion.update({
      where: { entryId_version: { entryId: entry.id, version: published.version } },
      data: { status: 'archived' },
      select: { id: true },
    });
  }

  private audit(
    tx: Tx,
    action: AdminAuditAction,
    actor: ContentActor,
    entryId: string,
    event: { details: AdminAuditPayload; before: AdminAuditPayload; after: AdminAuditPayload },
  ): Promise<void> {
    return this.auditLog.record(
      {
        action,
        outcome: 'success',
        actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
        target: { type: 'content_entry', id: entryId },
        details: { ...event.details, actorRole: actor.role },
        before: event.before,
        after: event.after,
      },
      tx,
    );
  }

  private refused(
    action: AdminAuditAction,
    actor: ContentActor,
    entryId: string | null,
    refusal: string,
    requestKey: string,
    extra: AdminAuditPayload = {},
  ): Promise<void> {
    return this.auditLog.recordBestEffort({
      action,
      outcome: 'refused',
      actor: { type: 'admin', adminId: actor.adminId, sessionId: actor.sessionId },
      target: entryId ? { type: 'content_entry', id: entryId } : null,
      details: { ...extra, refusal, attemptId: requestKey, actorRole: actor.role },
    });
  }
}

function draftData(draft: ContentDraft) {
  return {
    titleEn: draft.titleEn,
    titleFa: draft.titleFa,
    bodyEn: draft.bodyEn,
    bodyFa: draft.bodyFa,
    sortOrder: draft.sortOrder,
  };
}

async function touch(tx: Tx, id: string): Promise<void> {
  await tx.contentEntry.update({
    where: { id },
    data: { updatedAt: new Date() },
    select: { id: true },
  });
}

function notFound(message = 'No such content entry.'): ApiException {
  return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', message);
}

function conflict(message: string): ApiException {
  return new ApiException(HttpStatus.CONFLICT, 'CONFLICT', message);
}
