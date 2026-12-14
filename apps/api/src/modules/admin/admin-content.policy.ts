import type { ContentKindValue } from '@habit/shared-validation';
import type { AdminAuditPayload } from './admin-audit.js';
import type {
  AdminContentEntrySummary,
  AdminContentEntryView,
  AdminContentVersionStatus,
  AdminContentVersionView,
} from './admin-content.schemas.js';

/**
 * Pure parts of help content administration (backlog P10-10 part 1, ADR-0097): the admin views of
 * an entry and its versions, and the audit snapshot of an entry's state. Unit-tested without Nest.
 */

export interface ContentVersionRow {
  readonly version: number;
  readonly status: string;
  readonly titleEn: string;
  readonly titleFa: string;
  readonly bodyEn: string;
  readonly bodyFa: string;
  readonly sortOrder: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly publishedAt: Date | null;
}

export interface ContentEntryRow {
  readonly id: string;
  readonly kind: string;
  readonly slug: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly versions: readonly ContentVersionRow[];
}

const STATUSES: readonly AdminContentVersionStatus[] = ['draft', 'published', 'archived'];

function statusOf(value: string): AdminContentVersionStatus {
  return (STATUSES as readonly string[]).includes(value)
    ? (value as AdminContentVersionStatus)
    : 'archived';
}

/** Newest version first. */
function newestFirst(versions: readonly ContentVersionRow[]): ContentVersionRow[] {
  return [...versions].sort((a, b) => b.version - a.version);
}

export function versionWith(
  entry: Pick<ContentEntryRow, 'versions'>,
  status: AdminContentVersionStatus,
): ContentVersionRow | null {
  return entry.versions.find((v) => v.status === status) ?? null;
}

export function versionView(row: ContentVersionRow): AdminContentVersionView {
  return {
    version: row.version,
    status: statusOf(row.status),
    titleEn: row.titleEn,
    titleFa: row.titleFa,
    bodyEn: row.bodyEn,
    bodyFa: row.bodyFa,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
  };
}

export function entryView(entry: ContentEntryRow): AdminContentEntryView {
  return {
    id: entry.id,
    kind: entry.kind as ContentKindValue,
    slug: entry.slug,
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
    publishedVersion: versionWith(entry, 'published')?.version ?? null,
    draftVersion: versionWith(entry, 'draft')?.version ?? null,
    versions: newestFirst(entry.versions).map(versionView),
  };
}

/** The list row: titles of the published version, else the draft, else the newest version. */
export function entrySummary(entry: ContentEntryRow): AdminContentEntrySummary {
  const published = versionWith(entry, 'published');
  const draft = versionWith(entry, 'draft');
  const shown = published ?? draft ?? newestFirst(entry.versions)[0] ?? null;
  return {
    id: entry.id,
    kind: entry.kind as ContentKindValue,
    slug: entry.slug,
    publishedVersion: published?.version ?? null,
    draftVersion: draft?.version ?? null,
    titleEn: shown?.titleEn ?? '',
    titleFa: shown?.titleFa ?? '',
    sortOrder: shown?.sortOrder ?? 0,
    updatedAt: entry.updatedAt.toISOString(),
  };
}

/** Help articles first, then FAQ; by sort order, then slug (like the customer page). */
export function sortSummaries(items: AdminContentEntrySummary[]): AdminContentEntrySummary[] {
  const kindOrder = (k: string) => (k === 'help_article' ? 0 : 1);
  return items.sort(
    (a, b) =>
      kindOrder(a.kind) - kindOrder(b.kind) ||
      a.sortOrder - b.sortOrder ||
      a.slug.localeCompare(b.slug),
  );
}

/**
 * An entry's state for the audit record's `before` / `after`: which version is published and
 * which is the draft, and the English title of each (clipped by the redaction guard). Bodies are
 * not copied into the audit log: the versions themselves are kept.
 */
export function contentAuditState(
  entry: Pick<ContentEntryRow, 'versions'> | null,
): AdminAuditPayload {
  const published = entry ? versionWith(entry, 'published') : null;
  const draft = entry ? versionWith(entry, 'draft') : null;
  return {
    publishedVersion: published?.version ?? null,
    publishedTitle: published?.titleEn ?? null,
    draftVersion: draft?.version ?? null,
    draftTitle: draft?.titleEn ?? null,
  };
}

/** The next version number of an entry (1 for the first). */
export function nextVersion(entry: Pick<ContentEntryRow, 'versions'>): number {
  return entry.versions.reduce((max, v) => Math.max(max, v.version), 0) + 1;
}
