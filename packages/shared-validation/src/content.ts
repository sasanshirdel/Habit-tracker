import { z } from 'zod';

/**
 * Admin-editable help content (backlog P10-10 part 1, ADR-0097): the text rules and the **strict
 * text format** shared by the API (validation on write), the admin console (editor preview in fa
 * and en) and the web app (rendering of published content).
 *
 * The format is plain text with exactly three structures — no HTML, no links, no images:
 *
 * - paragraphs, separated by a blank line;
 * - bullet lists: consecutive lines starting with `- `;
 * - bold: `**text**` inside a line.
 *
 * Rendering builds React text nodes from {@link parseContentBlocks} (never `innerHTML`), so the
 * text cannot inject markup even if a rule here were bypassed. The write rules are the first
 * line: anything that looks like an HTML tag, a comment or a doctype, control characters and
 * bidirectional override characters are refused, so stored content is clean for any future
 * channel too.
 */

export const CONTENT_KIND_VALUES = ['faq', 'help_article'] as const;
export type ContentKindValue = (typeof CONTENT_KIND_VALUES)[number];

export const CONTENT_LIMITS = {
  slugMaxLength: 64,
  titleMaxLength: 160,
  bodyMaxLength: 5000,
  sortOrderMin: 0,
  sortOrderMax: 10_000,
} as const;

/** Lower-case words joined by single hyphens, e.g. `export-my-data`. */
export const CONTENT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Why a title or body is refused (the `code` of the validation issue). */
export type ContentTextProblem =
  | 'markup_not_allowed'
  | 'control_character'
  | 'bidi_control'
  | 'line_break_not_allowed';

// Anything a browser could read as a tag, closing tag, comment, doctype or processing
// instruction: `<a`, `</`, `<!`, `<?`. A lone `<` followed by a space or a digit stays allowed
// ("< 2 hours", "3 < 5").
const MARKUP = /<\s*[A-Za-z/!?]/;
// C0 / C1 controls except tab and line feed (carriage returns are normalised away first).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
// Bidirectional embeddings / overrides / isolates (text spoofing). ZWNJ / ZWJ (U+200C / U+200D)
// and the LRM / RLM marks stay allowed: Persian text needs them.
const BIDI = /[\u202A-\u202E\u2066-\u2069]/;

/**
 * The canonical form of a body: Unicode NFC, `\r\n` / `\r` → `\n`, trailing spaces of each line
 * dropped, at most one blank line in a row, no leading / trailing blank lines.
 */
export function normalizeContentBody(value: string): string {
  return value
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/u, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The canonical form of a title: NFC, inner whitespace runs collapsed to one space, trimmed. */
export function normalizeContentTitle(value: string): string {
  return value.normalize('NFC').replace(/[ \t]+/g, ' ').trim();
}

/** The problems of an already normalised text (empty = acceptable). */
export function contentTextProblems(value: string, multiLine: boolean): ContentTextProblem[] {
  const problems: ContentTextProblem[] = [];
  if (MARKUP.test(value)) problems.push('markup_not_allowed');
  if (!multiLine && /[\r\n]/.test(value)) problems.push('line_break_not_allowed');
  if (CONTROL.test(value)) problems.push('control_character');
  if (BIDI.test(value)) problems.push('bidi_control');
  return problems;
}

const PROBLEM_MESSAGES: Record<ContentTextProblem, string> = {
  markup_not_allowed: 'HTML-like markup is not allowed; use plain text, "- " lists and **bold**.',
  control_character: 'Control characters are not allowed.',
  bidi_control: 'Bidirectional override characters are not allowed.',
  line_break_not_allowed: 'A title is a single line.',
};

function contentText(max: number, multiLine: boolean) {
  return z
    .string()
    .transform((v) => (multiLine ? normalizeContentBody(v) : normalizeContentTitle(v)))
    .pipe(z.string().min(1).max(max))
    .superRefine((value, ctx) => {
      for (const problem of contentTextProblems(value, multiLine)) {
        ctx.addIssue({ code: 'custom', message: PROBLEM_MESSAGES[problem], params: { problem } });
      }
    });
}

/** A content title (one line, 1..160 characters after normalisation). */
export const contentTitleSchema = contentText(CONTENT_LIMITS.titleMaxLength, false);
/** A content body (the strict text format, 1..5000 characters after normalisation). */
export const contentBodySchema = contentText(CONTENT_LIMITS.bodyMaxLength, true);

export const contentKindSchema = z.enum(CONTENT_KIND_VALUES);
export const contentSlugSchema = z
  .string()
  .max(CONTENT_LIMITS.slugMaxLength)
  .regex(CONTENT_SLUG_PATTERN);

/**
 * The bilingual text of one content version: **both** languages are required (a published entry
 * is never shown half-translated), plus its position in its list.
 */
export const contentDraftSchema = z.strictObject({
  titleEn: contentTitleSchema,
  titleFa: contentTitleSchema,
  bodyEn: contentBodySchema,
  bodyFa: contentBodySchema,
  sortOrder: z.number().int().min(CONTENT_LIMITS.sortOrderMin).max(CONTENT_LIMITS.sortOrderMax),
});
export type ContentDraftInput = z.input<typeof contentDraftSchema>;
export type ContentDraft = z.output<typeof contentDraftSchema>;

/** `GET /help?locale=` — the language of the answer (default `en`). */
export const helpContentQuerySchema = z.strictObject({
  locale: z.enum(['en', 'fa']).default('en'),
});
export type HelpContentQuery = z.output<typeof helpContentQuerySchema>;

// ── Rendering model ─────────────────────────────────────────────────────────────────────────

/** A run of text inside a line; `strong` = between `**` markers. */
export interface ContentInline {
  readonly text: string;
  readonly strong: boolean;
}

export type ContentBlock =
  | { readonly type: 'paragraph'; readonly lines: readonly (readonly ContentInline[])[] }
  | { readonly type: 'list'; readonly items: readonly (readonly ContentInline[])[] };

/**
 * Splits a line at `**` markers. An unmatched trailing `**` stays literal text. Empty runs are
 * dropped.
 */
export function parseContentInline(line: string): ContentInline[] {
  const parts = line.split('**');
  // An even number of parts means one marker has no partner: keep the last marker as text.
  if (parts.length % 2 === 0) {
    const last = parts.pop() ?? '';
    parts[parts.length - 1] = `${parts[parts.length - 1] ?? ''}**${last}`;
  }
  return parts
    .map((text, i) => ({ text, strong: i % 2 === 1 }))
    .filter((run) => run.text !== '');
}

/** The blocks of a body in the strict text format (the input is normalised first). */
export function parseContentBlocks(body: string): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const chunk of normalizeContentBody(body).split('\n\n')) {
    if (chunk === '') continue;
    let paragraph: ContentInline[][] = [];
    let list: ContentInline[][] = [];
    const flushParagraph = () => {
      if (paragraph.length > 0) blocks.push({ type: 'paragraph', lines: paragraph });
      paragraph = [];
    };
    const flushList = () => {
      if (list.length > 0) blocks.push({ type: 'list', items: list });
      list = [];
    };
    for (const line of chunk.split('\n')) {
      const item = /^\s*-\s+(.*)$/.exec(line);
      if (item) {
        flushParagraph();
        list.push(parseContentInline(item[1] ?? ''));
      } else {
        flushList();
        paragraph.push(parseContentInline(line));
      }
    }
    flushParagraph();
    flushList();
  }
  return blocks;
}
