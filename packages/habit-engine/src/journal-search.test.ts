import { describe, expect, it } from 'vitest';
import {
  buildSearchText,
  highlightRanges,
  JOURNAL_SEARCH_LIMITS,
  normalizeSearchText,
  queryTokens,
  searchSnippet,
  searchTokens,
  toPrefixTsQuery,
} from './journal-search.js';
import { Gen } from './test-support/random.js';

// Unit tests of the journal search normaliser (P5-03, ADR-0051).
const ZWNJ = '\u200C';
const marked = (text: string, ranges: { start: number; end: number }[]) =>
  ranges.map((r) => text.slice(r.start, r.end));

describe('normalizeSearchText', () => {
  it('maps Arabic yeh / kaf / teh marbuta to the Persian letters', () => {
    expect(normalizeSearchText('علي')).toBe('علی');
    expect(normalizeSearchText('كتاب')).toBe('کتاب');
    expect(normalizeSearchText('مدرسة')).toBe('مدرسه');
    expect(normalizeSearchText('مصطفى')).toBe('مصطفی');
    expect(normalizeSearchText('ٱلله')).toBe('الله');
  });

  it('drops diacritics, tatweel, hamza and madda marks, and invisible controls', () => {
    expect(normalizeSearchText('كِتَابٌ')).toBe('کتاب');
    expect(normalizeSearchText('خـــوب')).toBe('خوب');
    expect(normalizeSearchText('آب')).toBe('اب');
    expect(normalizeSearchText('أحمد إيران')).toBe('احمد ایران');
    expect(normalizeSearchText('خانۀ')).toBe('خانه');
    expect(normalizeSearchText('مسئله')).toBe('مسیله');
    expect(normalizeSearchText('\u200Fسلام\u200E')).toBe('سلام');
    expect(normalizeSearchText('caf\u00E9 Na\u0301ive')).toBe('cafe naive');
  });

  it('turns Persian and Arabic-Indic digits into ASCII and lower-cases', () => {
    expect(normalizeSearchText('۱۴۰۵ و ٢٠٢٦ ABC')).toBe('1405 و 2026 abc');
  });

  it('decomposes Arabic presentation forms and full-width Latin', () => {
    expect(normalizeSearchText('\uFEDB\uFE98\uFe8E\uFE8F')).toBe('کتاب');
    expect(normalizeSearchText('ＡＢＣ')).toBe('abc');
  });

  it('keeps the ZWNJ and is idempotent', () => {
    expect(normalizeSearchText(`می${ZWNJ}روم`)).toBe(`می${ZWNJ}روم`);
    const gen = new Gen(7);
    const alphabet = [...'abcAZ ي ك ی ک ۱٢ ـ َ آ', ZWNJ, '\u200F', 'é', 'ۀ', 'Σ', '😀'];
    for (let i = 0; i < 300; i += 1) {
      const text = Array.from({ length: gen.int(0, 30) }, () => gen.pick(alphabet)).join('');
      const once = normalizeSearchText(text);
      expect(normalizeSearchText(once)).toBe(once);
    }
  });
});

describe('searchTokens / buildSearchText', () => {
  it('splits on punctuation and whitespace, de-duplicates, and keeps digits', () => {
    expect(searchTokens('Hello, hello world! «سلام» ۱۲ ok-done')).toEqual([
      'hello',
      'world',
      'سلام',
      '12',
      'ok',
      'done',
    ]);
  });

  it('indexes a ZWNJ word joined and by its parts', () => {
    expect(searchTokens(`کتاب${ZWNJ}ها را می${ZWNJ}خوانم`)).toEqual([
      'کتابها',
      'کتاب',
      'ها',
      'را',
      'میخوانم',
      'می',
      'خوانم',
    ]);
  });

  it('cuts long tokens and joins title and body', () => {
    const long = 'a'.repeat(100);
    expect(searchTokens(long)).toEqual(['a'.repeat(JOURNAL_SEARCH_LIMITS.tokenMaxLength)]);
    expect(buildSearchText('Morning run', null, 'Ran 5 km')).toBe('morning run ran 5 km');
    expect(buildSearchText(null, '')).toBe('');
  });
});

describe('queryTokens / toPrefixTsQuery', () => {
  it('normalises the query like the index (Arabic yeh, digits, ZWNJ joined)', () => {
    expect(queryTokens('علي  ۱۴')).toEqual(['علی', '14']);
    expect(queryTokens(`کتاب${ZWNJ}ها`)).toEqual(['کتابها']);
    expect(queryTokens('  ,,, ')).toEqual([]);
    expect(queryTokens('a b c d e f g h i j').length).toBe(JOURNAL_SEARCH_LIMITS.queryMaxTokens);
  });

  it('builds an all-prefix tsquery, or null', () => {
    expect(toPrefixTsQuery(['run', 'کتاب'])).toBe("'run':* & 'کتاب':*");
    expect(toPrefixTsQuery([])).toBeNull();
    expect(toPrefixTsQuery(["it's"])).toBe("'it''s':*");
  });

  it('every query word of an indexed text matches some index token by prefix', () => {
    const gen = new Gen(11);
    const words = ['کتاب', `می${ZWNJ}روم`, 'علي', 'Run', '۱۴۰۵', 'café', 'خـوب', 'كار'];
    for (let i = 0; i < 200; i += 1) {
      const text = Array.from({ length: gen.int(1, 6) }, () => gen.pick(words)).join(' ');
      const index = searchTokens(text);
      const word = gen.pick(text.split(' '));
      for (const token of queryTokens(word.slice(0, Math.max(1, gen.int(1, word.length))))) {
        expect(index.some((t) => t.startsWith(token))).toBe(true);
      }
    }
  });
});

describe('highlightRanges', () => {
  it('marks the matched prefix in the original text', () => {
    const text = 'Running and runs, not a rerun';
    expect(marked(text, highlightRanges(text, ['run']))).toEqual(['Run', 'run']);
  });

  it('matches across spelling variants and maps back to original characters', () => {
    const text = 'امروز با علي به كتابخانه رفتم';
    expect(marked(text, highlightRanges(text, queryTokens('علی کتاب')))).toEqual(['علي', 'كتاب']);
    const digits = 'سال ۱۴۰۵ خوب بود';
    expect(marked(digits, highlightRanges(digits, queryTokens('1405')))).toEqual(['۱۴۰۵']);
    const diacritics = 'كِتَابٌ خوب';
    expect(marked(diacritics, highlightRanges(diacritics, ['کتاب']))).toEqual(['كِتَابٌ']);
  });

  it('highlights a ZWNJ word joined or by part', () => {
    const text = `کتاب${ZWNJ}ها را می${ZWNJ}خوانم`;
    expect(marked(text, highlightRanges(text, ['کتابها']))).toEqual([`کتاب${ZWNJ}ها`]);
    expect(marked(text, highlightRanges(text, ['خوان']))).toEqual(['خوان']);
    expect(highlightRanges(text, [])).toEqual([]);
  });
});

describe('searchSnippet', () => {
  it('returns short text whole with its matches', () => {
    expect(searchSnippet('A  short\n\nnote', ['note'])).toEqual({
      text: 'A short note',
      ranges: [{ start: 8, end: 12 }],
      cutStart: false,
      cutEnd: false,
    });
  });

  it('centres a long text on the first match', () => {
    const text = `${'filler '.repeat(60)}the keyword here ${'tail '.repeat(60)}`;
    const snippet = searchSnippet(text, ['keyword'], 80);
    expect(snippet.cutStart).toBe(true);
    expect(snippet.cutEnd).toBe(true);
    expect(snippet.text.length).toBeLessThanOrEqual(100);
    expect(marked(snippet.text, snippet.ranges)).toEqual(['keyword']);
  });

  it('starts at the beginning without a match', () => {
    const snippet = searchSnippet('word '.repeat(100), ['zzz'], 40);
    expect(snippet.cutStart).toBe(false);
    expect(snippet.text.startsWith('word')).toBe(true);
    expect(snippet.ranges).toEqual([]);
  });
});
