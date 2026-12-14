import { CONTENT_KINDS, type ContentKind, type HelpContentResponse } from '@habit/shared-types';

/**
 * The published help content as one cacheable value (backlog P10-10 part 1, ADR-0097): both
 * languages of every published version, ordered for display. Pure: built from rows, encoded for
 * the shared Redis cache, decoded defensively (anything malformed is a cache miss).
 */
export interface PublishedContentItem {
  readonly kind: ContentKind;
  readonly slug: string;
  readonly version: number;
  readonly sortOrder: number;
  readonly titleEn: string;
  readonly titleFa: string;
  readonly bodyEn: string;
  readonly bodyFa: string;
  readonly publishedAt: string;
}

const KIND_ORDER: Readonly<Record<ContentKind, number>> = { help_article: 0, faq: 1 };

export function isContentKind(value: unknown): value is ContentKind {
  return typeof value === 'string' && (CONTENT_KINDS as readonly string[]).includes(value);
}

/** Help articles first, then FAQ; inside a kind by sort order, then slug. */
export function sortPublished(items: readonly PublishedContentItem[]): PublishedContentItem[] {
  return [...items].sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      a.sortOrder - b.sortOrder ||
      a.slug.localeCompare(b.slug),
  );
}

/** One language of the snapshot, as the customer API answers it. */
export function helpResponse(
  items: readonly PublishedContentItem[],
  locale: 'en' | 'fa',
): HelpContentResponse {
  return {
    locale,
    items: items.map((item) => ({
      kind: item.kind,
      slug: item.slug,
      title: locale === 'fa' ? item.titleFa : item.titleEn,
      body: locale === 'fa' ? item.bodyFa : item.bodyEn,
      version: item.version,
      publishedAt: item.publishedAt,
    })),
  };
}

const CACHE_VERSION = 1;

export function encodeSnapshot(items: readonly PublishedContentItem[]): string {
  return JSON.stringify({ v: CACHE_VERSION, items });
}

const STRING_FIELDS = ['slug', 'titleEn', 'titleFa', 'bodyEn', 'bodyFa', 'publishedAt'] as const;

/** A cached snapshot, or `null` when missing, malformed or of another cache version. */
export function decodeSnapshot(raw: string | null | undefined): PublishedContentItem[] | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { v, items } = parsed as { v?: unknown; items?: unknown };
  if (v !== CACHE_VERSION || !Array.isArray(items)) return null;
  const out: PublishedContentItem[] = [];
  for (const item of items as unknown[]) {
    if (typeof item !== 'object' || item === null) return null;
    const row = item as Record<string, unknown>;
    if (!isContentKind(row.kind)) return null;
    if (!Number.isInteger(row.version) || !Number.isInteger(row.sortOrder)) return null;
    if (STRING_FIELDS.some((f) => typeof row[f] !== 'string')) return null;
    out.push({
      kind: row.kind,
      slug: row.slug as string,
      version: row.version as number,
      sortOrder: row.sortOrder as number,
      titleEn: row.titleEn as string,
      titleFa: row.titleFa as string,
      bodyEn: row.bodyEn as string,
      bodyFa: row.bodyFa as string,
      publishedAt: row.publishedAt as string,
    });
  }
  return out;
}
