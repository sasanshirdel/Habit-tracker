import { describe, expect, it } from 'vitest';
import {
  contentAuditState,
  entrySummary,
  entryView,
  nextVersion,
  sortSummaries,
  type ContentEntryRow,
  type ContentVersionRow,
} from './admin-content.policy.js';
import { redactAuditPayload } from './admin-audit.js';

// Unit (backlog P10-10 part 1, ADR-0097): admin views and audit snapshots of help content.
const at = new Date('2027-01-19T09:00:00.000Z');
const version = (n: number, status: string, title = `Title ${n}`): ContentVersionRow => ({
  version: n,
  status,
  titleEn: title,
  titleFa: `عنوان ${n}`,
  bodyEn: `Body ${n}`,
  bodyFa: `متن ${n}`,
  sortOrder: n * 10,
  createdAt: at,
  updatedAt: at,
  publishedAt: status === 'draft' ? null : at,
});
const entry = (
  versions: ContentVersionRow[],
  over: Partial<ContentEntryRow> = {},
): ContentEntryRow => ({
  id: '01970000-0000-7000-8000-0000000c0001',
  kind: 'faq',
  slug: 'missed-a-day',
  createdAt: at,
  updatedAt: at,
  versions,
  ...over,
});

describe('help content admin views', () => {
  it('lists versions newest first and names the published and draft versions', () => {
    const view = entryView(
      entry([version(1, 'archived'), version(3, 'draft'), version(2, 'published')]),
    );
    expect(view.versions.map((v) => [v.version, v.status])).toEqual([
      [3, 'draft'],
      [2, 'published'],
      [1, 'archived'],
    ]);
    expect(view).toMatchObject({ publishedVersion: 2, draftVersion: 3 });
    expect(view.versions[0]?.publishedAt).toBeNull();
  });

  it('summaries show the published title, else the draft, else the newest', () => {
    expect(entrySummary(entry([version(1, 'published'), version(2, 'draft')])).titleEn).toBe(
      'Title 1',
    );
    expect(entrySummary(entry([version(1, 'archived'), version(2, 'draft')])).titleEn).toBe(
      'Title 2',
    );
    expect(entrySummary(entry([version(1, 'archived'), version(2, 'archived')]))).toMatchObject({
      titleEn: 'Title 2',
      publishedVersion: null,
      draftVersion: null,
    });
  });

  it('sorts help articles before FAQ, then by order and slug', () => {
    const a = entrySummary(entry([version(1, 'published')], { kind: 'faq', slug: 'b' }));
    const b = entrySummary(entry([version(1, 'published')], { kind: 'help_article', slug: 'z' }));
    const c = entrySummary(entry([version(1, 'published')], { kind: 'faq', slug: 'a' }));
    expect(sortSummaries([a, b, c]).map((s) => s.slug)).toEqual(['z', 'a', 'b']);
  });

  it('next version and audit state (no bodies; survives the redaction guard)', () => {
    expect(nextVersion(entry([]))).toBe(1);
    expect(nextVersion(entry([version(1, 'archived'), version(4, 'published')]))).toBe(5);
    const state = contentAuditState(
      entry([version(2, 'published', 'How streaks work'), version(3, 'draft')]),
    );
    expect(state).toEqual({
      publishedVersion: 2,
      publishedTitle: 'How streaks work',
      draftVersion: 3,
      draftTitle: 'Title 3',
    });
    expect(redactAuditPayload(state)).toEqual(state);
    expect(contentAuditState(null)).toEqual({
      publishedVersion: null,
      publishedTitle: null,
      draftVersion: null,
      draftTitle: null,
    });
  });
});
