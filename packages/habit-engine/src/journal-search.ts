/**
 * Journal search text (backlog P5-03, ADR-0051): one Persian-aware normaliser shared by the API
 * (the stored `search_text` and the query) and the web (highlighting), so what is indexed, what
 * is searched and what is highlighted always agree.
 *
 * PostgreSQL ships no Persian stemmer or dictionary and we add no extension, so the database never
 * parses journal text: the API stores the normalised, de-duplicated tokens of an entry as a
 * space-separated `search_text`, indexes `array_to_tsvector(string_to_array(search_text, ' '))`
 * (GIN) and searches with a `tsquery` built here (`'token':*` joined by `&`) — stemming-free
 * prefix matching, independent of the database locale and text-search parser.
 *
 * Normalisation, per code point (so offsets map back to the original text for highlighting):
 * compatibility decomposition (Arabic presentation forms, full-width Latin), combining marks
 * dropped (Arabic diacritics/harakat, superscript alef, hamza above/below, madda, Latin accents),
 * Arabic ي/ى/ئ → Persian ی, ك → ک, ة/ە/ہ/ھ → ه, ٱ → ا, Persian ۰–۹ and Arabic-Indic ٠–٩ digits →
 * ASCII, tatweel and invisible format characters removed, lower case. The zero-width non-joiner
 * (ZWNJ, U+200C) joins the parts of one Persian word (می‌روم, کتاب‌ها): an indexed word with a ZWNJ
 * yields the joined form and each part; a query word yields the joined form only.
 */

export const JOURNAL_SEARCH_LIMITS = {
  /** A token longer than this is cut (it still matches by prefix). */
  tokenMaxLength: 64,
  /** Distinct tokens kept per entry. */
  entryMaxTokens: 4000,
  /** Query words used (more are ignored). */
  queryMaxTokens: 8,
  /** Snippet length in characters (UTF-16 units), roughly. */
  snippetLength: 160,
} as const;

const ZWNJ = '\u200C';

const LETTER_MAP: Readonly<Record<string, string>> = {
  '\u064A': '\u06CC', // ي Arabic yeh → ی
  '\u0649': '\u06CC', // ى alef maksura → ی
  '\u0643': '\u06A9', // ك Arabic kaf → ک
  '\u0629': '\u0647', // ة teh marbuta → ه
  '\u06D5': '\u0647', // ە ae (ۀ decomposes to it) → ه
  '\u06C1': '\u0647', // ہ heh goal → ه
  '\u06BE': '\u0647', // ھ heh doachashmee → ه
  '\u0671': '\u0627', // ٱ alef wasla → ا
};

/**
 * Removed outright: tatweel and invisible format / bidi controls (not the ZWNJ). The ZWJ is an
 * alternative of its own, not a class member (a lone joiner inside a class is "misleading").
 */
const DROPPED =
  /^(?:[\u0640\u00AD\u061C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|\u200D)$/u;
/** Zero-width space: a word break. */
const ZWSP = '\u200B';
const MARK = /\p{M}/u;
const MARKS = /[\p{Mn}\p{Me}]/gu;
const WORD_CHAR = /[\p{L}\p{N}\p{Mc}\u200C]/u;

function normalizeCodePoint(ch: string): string {
  if (ch === ZWNJ) return ZWNJ;
  if (ch === ZWSP) return ' ';
  if (DROPPED.test(ch)) return '';
  const code = ch.codePointAt(0)!;
  if (code >= 0x06f0 && code <= 0x06f9) return String.fromCharCode(48 + code - 0x06f0);
  if (code >= 0x0660 && code <= 0x0669) return String.fromCharCode(48 + code - 0x0660);
  if (code < 0x80) return ch.toLowerCase();
  let out = '';
  for (const part of ch.normalize('NFKD').replace(MARKS, '')) {
    const mapped = LETTER_MAP[part] ?? part;
    out += DROPPED.test(mapped) ? '' : mapped.toLowerCase();
  }
  return out.normalize('NFC');
}

const cache = new Map<string, string>();
function normalizeCached(ch: string): string {
  let out = cache.get(ch);
  if (out === undefined) {
    out = normalizeCodePoint(ch);
    if (cache.size < 4096) cache.set(ch, out);
  }
  return out;
}

/** The normalised form of a text (code point by code point; ZWNJ kept). Idempotent. */
export function normalizeSearchText(text: string): string {
  let out = '';
  for (const ch of text) out += normalizeCached(ch);
  return out;
}

/** Splits normalised text into words (letters, digits, spacing marks and ZWNJ). */
function words(normalized: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const ch of normalized) {
    if (WORD_CHAR.test(ch) || (MARK.test(ch) && current !== '')) current += ch;
    else if (current !== '') {
      out.push(current);
      current = '';
    }
  }
  if (current !== '') out.push(current);
  return out;
}

const cut = (token: string) =>
  Array.from(token).slice(0, JOURNAL_SEARCH_LIMITS.tokenMaxLength).join('');

function wordParts(word: string): string[] {
  return word.split(ZWNJ).filter((p) => p !== '');
}

/** The distinct index tokens of a text: every word joined across ZWNJs, and each ZWNJ part. */
export function searchTokens(text: string): string[] {
  const seen = new Set<string>();
  for (const word of words(normalizeSearchText(text))) {
    const parts = wordParts(word);
    if (parts.length === 0) continue;
    seen.add(cut(parts.join('')));
    if (parts.length > 1) for (const part of parts) seen.add(cut(part));
    if (seen.size >= JOURNAL_SEARCH_LIMITS.entryMaxTokens) break;
  }
  return [...seen].slice(0, JOURNAL_SEARCH_LIMITS.entryMaxTokens);
}

/** The stored `search_text` of an entry: the tokens of its title and body, space-separated. */
export function buildSearchText(...texts: ReadonlyArray<string | null | undefined>): string {
  return searchTokens(texts.filter((t): t is string => !!t).join('\n')).join(' ');
}

/** The words of a search query (ZWNJ-joined, distinct, at most `queryMaxTokens`). */
export function queryTokens(query: string): string[] {
  const seen = new Set<string>();
  for (const word of words(normalizeSearchText(query))) {
    const joined = wordParts(word).join('');
    if (joined !== '') seen.add(cut(joined));
    if (seen.size >= JOURNAL_SEARCH_LIMITS.queryMaxTokens) break;
  }
  return [...seen];
}

/**
 * A PostgreSQL `tsquery` literal for the tokens: every token as a prefix, all required
 * (`'a':* & 'b':*`), or `null` for no tokens. Tokens hold only letters, digits and marks, and quotes
 * and backslashes are escaped anyway; pass it as a bound parameter cast with `::tsquery`.
 */
export function toPrefixTsQuery(tokens: readonly string[]): string | null {
  if (tokens.length === 0) return null;
  return tokens.map((t) => `'${t.replace(/\\/g, '\\\\').replace(/'/g, "''")}':*`).join(' & ');
}

export interface TextRange {
  /** Start offset in the original text (UTF-16 units, inclusive). */
  start: number;
  /** End offset in the original text (UTF-16 units, exclusive). */
  end: number;
}

/**
 * Where the query tokens match in `text`: for every word (and every ZWNJ part of it) whose
 * normalised form starts with a token, the original characters of that prefix. Sorted, merged.
 */
export function highlightRanges(text: string, tokens: readonly string[]): TextRange[] {
  if (tokens.length === 0 || text === '') return [];
  // Normalised characters with the original range each came from.
  const chars: { ch: string; start: number; end: number }[] = [];
  let offset = 0;
  for (const original of text) {
    const end = offset + original.length;
    for (const ch of normalizeCached(original)) chars.push({ ch, start: offset, end });
    offset = end;
  }
  const ranges: TextRange[] = [];
  const consider = (run: typeof chars) => {
    const letters = run.filter((c) => c.ch !== ZWNJ);
    const joined = letters.map((c) => c.ch).join('');
    const pieces: (typeof chars)[] = [letters];
    let part: typeof chars = [];
    for (const c of run) {
      if (c.ch === ZWNJ) {
        if (part.length) pieces.push(part);
        part = [];
      } else part.push(c);
    }
    if (part.length && part.length !== letters.length) pieces.push(part);
    for (const piece of pieces) {
      const form = piece === letters ? joined : piece.map((c) => c.ch).join('');
      for (const token of tokens) {
        if (!form.startsWith(token)) continue;
        // `token.length` normalised UTF-16 units → the characters covering them.
        let units = 0;
        let last = 0;
        while (last < piece.length && units < token.length) {
          units += piece[last]!.ch.length;
          last += 1;
        }
        let end = piece[Math.max(0, last - 1)]!.end;
        // Take the marks / tatweel that trail the last matched letter (they normalise to nothing).
        for (const next of text.slice(end)) {
          if (normalizeCached(next) !== '') break;
          end += next.length;
        }
        ranges.push({ start: piece[0]!.start, end });
      }
    }
  };
  let run: typeof chars = [];
  for (const c of chars) {
    if (WORD_CHAR.test(c.ch) || (MARK.test(c.ch) && run.length > 0)) run.push(c);
    else if (run.length) {
      consider(run);
      run = [];
    }
  }
  if (run.length) consider(run);
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextRange[] = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) prev.end = Math.max(prev.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

export interface SearchSnippet {
  text: string;
  /** Matches inside `text`. */
  ranges: TextRange[];
  /** Text was cut before / after the snippet. */
  cutStart: boolean;
  cutEnd: boolean;
}

/**
 * A short excerpt of `text` around its first match (or its start), with the matches inside it.
 * Whitespace runs collapse to one space first; cuts fall on whitespace where possible.
 */
export function searchSnippet(
  text: string,
  tokens: readonly string[],
  length: number = JOURNAL_SEARCH_LIMITS.snippetLength,
): SearchSnippet {
  const flat = text.replace(/\s+/gu, ' ').trim();
  const all = highlightRanges(flat, tokens);
  if (flat.length <= length) return { text: flat, ranges: all, cutStart: false, cutEnd: false };
  const first = all[0];
  let start = first ? Math.max(0, first.start - Math.floor(length / 4)) : 0;
  if (start > 0) {
    const space = flat.lastIndexOf(' ', start);
    start = space > start - 20 && space >= 0 ? space + 1 : start;
  }
  let end = Math.min(flat.length, start + length);
  if (end < flat.length) {
    const space = flat.indexOf(' ', end);
    end = space >= 0 && space - end < 20 ? space : end;
  }
  // Never split a surrogate pair.
  const isLow = (i: number) => {
    const c = flat.charCodeAt(i);
    return c >= 0xdc00 && c <= 0xdfff;
  };
  if (start > 0 && isLow(start)) start -= 1;
  if (end < flat.length && isLow(end)) end += 1;
  const ranges = all
    .filter((r) => r.end > start && r.start < end)
    .map((r) => ({ start: Math.max(r.start, start) - start, end: Math.min(r.end, end) - start }));
  return {
    text: flat.slice(start, end),
    ranges,
    cutStart: start > 0,
    cutEnd: end < flat.length,
  };
}
