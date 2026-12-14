import { describe, expect, it } from 'vitest';
import {
  decodeSnapshot,
  encodeSnapshot,
  helpResponse,
  sortPublished,
  type PublishedContentItem,
} from './content-snapshot.js';

// Unit (backlog P10-10 part 1, ADR-0097): the published help content snapshot and its cache form.
const item = (over: Partial<PublishedContentItem> = {}): PublishedContentItem => ({
  kind: 'faq',
  slug: 'missed-a-day',
  version: 2,
  sortOrder: 10,
  titleEn: 'What if I miss a day?',
  titleFa: 'اگر یک روز جا بماند چه می‌شود؟',
  bodyEn: 'Grace days keep a day open.',
  bodyFa: 'روزهای مهلت یک روز را باز نگه می‌دارند.',
  publishedAt: '2027-01-19T09:00:00.000Z',
  ...over,
});

describe('help content snapshot', () => {
  it('orders help articles first, then by sort order and slug', () => {
    const sorted = sortPublished([
      item({ slug: 'b', sortOrder: 5 }),
      item({ kind: 'help_article', slug: 'z', sortOrder: 99 }),
      item({ slug: 'a', sortOrder: 5 }),
      item({ slug: 'c', sortOrder: 1 }),
    ]);
    expect(sorted.map((i) => i.slug)).toEqual(['z', 'c', 'a', 'b']);
  });

  it('answers one language only', () => {
    expect(helpResponse([item()], 'fa')).toEqual({
      locale: 'fa',
      items: [
        {
          kind: 'faq',
          slug: 'missed-a-day',
          title: 'اگر یک روز جا بماند چه می‌شود؟',
          body: 'روزهای مهلت یک روز را باز نگه می‌دارند.',
          version: 2,
          publishedAt: '2027-01-19T09:00:00.000Z',
        },
      ],
    });
    expect(JSON.stringify(helpResponse([item()], 'en'))).not.toContain('مهلت');
  });

  it('round-trips through the cache encoding; anything malformed is a miss', () => {
    const items = [item(), item({ kind: 'help_article', slug: 'start' })];
    expect(decodeSnapshot(encodeSnapshot(items))).toEqual(items);
    expect(decodeSnapshot(encodeSnapshot([]))).toEqual([]);
    for (const bad of [
      null,
      undefined,
      '',
      'not json',
      '{"v":2,"items":[]}',
      '{"v":1}',
      JSON.stringify({ v: 1, items: [{ ...item(), kind: 'draft' }] }),
      JSON.stringify({ v: 1, items: [{ ...item(), version: '2' }] }),
      JSON.stringify({ v: 1, items: [{ ...item(), bodyFa: null }] }),
    ]) {
      expect(decodeSnapshot(bad)).toBeNull();
    }
  });
});
