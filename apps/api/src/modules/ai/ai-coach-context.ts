import {
  AI_COACH_LIMITS,
  AI_CONTEXT_SOURCES,
  type AiContextSection,
  type AiContextSource,
  type AiContextSources,
} from '@habit/shared-types';

/**
 * The AI coach's context builder (backlog P7-03, ADR-0063 §4). **Pure**: it gets the user's own
 * data, already loaded and scoped to the user and the window by `AiCoachDataLoader`, and turns the
 * enabled sources into the exact text sent to the provider. Rules:
 *
 * - **only enabled sources** appear (the loader also skips disabled ones — data minimisation twice);
 *   `journal` and `mood` are off by default and need the user's explicit toggle;
 * - **bounded**: a fixed window (14 local days), at most {@link SECTION_ITEM_MAX} items per section
 *   (7 journal entries of ≤ 280 characters), and a token budget — over budget, items are dropped
 *   from the lowest-priority section first (journal, mood, insights, focus, tasks/goals, habits);
 * - **data, never instructions**: each source is one `<user-data source="…">` block; user text is
 *   flattened to one line with `<` and `>` replaced, so it can never close a block or open a tag;
 * - **cheap PII redaction**: e-mail addresses, links and long digit runs (phone, card or id
 *   numbers, Latin or Persian digits) become `[email]`, `[link]` and `[number]`.
 *
 * Never part of the context: the user's e-mail or profile, other users' data, keys or secrets,
 * notes of focus sessions, habits or mood check-ins (free text the user did not opt in to share).
 */

export const SECTION_ITEM_MAX = 20;
export const JOURNAL_ENTRY_MAX = 7;
export const JOURNAL_BODY_MAX = 280;
export const NAME_MAX = 80;

export interface CoachHabitItem {
  readonly name: string;
  readonly type: string;
  /** Local days in the window the habit was recorded as done (latest record per day = set). */
  readonly doneDays: number;
  readonly skippedDays: number;
}
export interface CoachGoalItem {
  readonly title: string;
  readonly status: string;
  readonly targetDate: string | null;
}
export interface CoachTaskItem {
  readonly title: string;
  readonly status: string;
  readonly priority: string;
  readonly dueDate: string | null;
}
export interface CoachFocusSummary {
  readonly completedSessions: number;
  readonly focusMinutes: number;
  readonly abandonedSessions: number;
  readonly activeDays: number;
}
export interface CoachInsightItem {
  readonly type: string;
  readonly subjectKind: string;
  readonly status: string;
}
export interface CoachMoodDay {
  readonly date: string;
  readonly mood: number | null;
  readonly energy: number | null;
  readonly stress: number | null;
}
export interface CoachJournalItem {
  readonly date: string;
  readonly title: string | null;
  readonly body: string;
}

/** The user's data for the window, by source; a missing key = not loaded (source off). */
export interface CoachContextData {
  readonly habits?: readonly CoachHabitItem[];
  readonly goals?: readonly CoachGoalItem[];
  readonly tasks?: readonly CoachTaskItem[];
  readonly tasksCompleted?: number;
  readonly focus?: CoachFocusSummary;
  readonly insights?: readonly CoachInsightItem[];
  readonly mood?: readonly CoachMoodDay[];
  readonly journal?: readonly CoachJournalItem[];
}

export interface CoachContextInput {
  readonly sources: AiContextSources;
  /** Local dates, inclusive. */
  readonly window: { readonly from: string; readonly to: string };
  readonly data: CoachContextData;
  readonly budgetTokens?: number;
}

export interface CoachContext {
  readonly sections: AiContextSection[];
  readonly text: string;
  readonly estimatedTokens: number;
  readonly budgetTokens: number;
  readonly truncated: boolean;
}

/** The same estimate the fake provider and the quota reservation use: ⌈characters ÷ 4⌉. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
const LINK = /\b(?:https?:\/\/|www\.)\S+/giu;
// 7+ digits (Latin, Persian or Arabic-Indic), optionally separated by spaces, dots or dashes.
const LONG_NUMBER = /\+?[0-9۰-۹٠-٩](?:[\s.-]?[0-9۰-۹٠-٩]){6,}/gu;
// eslint-disable-next-line no-control-regex -- strips control characters on purpose
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** Redacts obvious PII patterns (cheap, best effort — not a guarantee). */
export function redactPii(text: string): string {
  return text.replace(EMAIL, '[email]').replace(LINK, '[link]').replace(LONG_NUMBER, '[number]');
}

/** One line of user text, safe inside a data block: no controls, no `<>`, redacted, ≤ `max`. */
export function cleanText(text: string, max: number): string {
  const flat = redactPii(text.normalize('NFC'))
    .replace(CONTROL, ' ')
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .replace(/\s+/gu, ' ')
    .trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}

const avg = (value: number | null) => (value === null ? '–' : String(Math.round(value * 10) / 10));

function habitLines(items: readonly CoachHabitItem[]): string[] {
  return [...items]
    .sort((a, b) => b.doneDays - a.doneDays || a.name.localeCompare(b.name))
    .map(
      (h) =>
        `- ${cleanText(h.name, NAME_MAX)} (${h.type}): done on ${h.doneDays} days` +
        (h.skippedDays ? `, skipped ${h.skippedDays}` : ''),
    );
}

function tasksGoalsLines(data: CoachContextData, today: string): string[] {
  const goals = [...(data.goals ?? [])]
    .sort((a, b) => (a.targetDate ?? '9999').localeCompare(b.targetDate ?? '9999'))
    .map(
      (g) =>
        `- goal: ${cleanText(g.title, NAME_MAX)} (${g.status}` +
        (g.targetDate ? `, target ${g.targetDate})` : ')'),
    );
  const tasks = [...(data.tasks ?? [])]
    .sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'))
    .map(
      (t) =>
        `- task: ${cleanText(t.title, NAME_MAX)} (${t.status}, priority ${t.priority}` +
        (t.dueDate ? `, due ${t.dueDate}${t.dueDate < today ? ', overdue' : ''})` : ')'),
    );
  const done =
    data.tasksCompleted !== undefined
      ? [`- tasks completed in this window: ${data.tasksCompleted}`]
      : [];
  return [...done, ...goals.slice(0, SECTION_ITEM_MAX / 2), ...tasks];
}

function focusLines(focus: CoachFocusSummary): string[] {
  return [
    `- completed focus sessions: ${focus.completedSessions} (${focus.focusMinutes} minutes, on ${focus.activeDays} days)`,
    `- abandoned focus sessions: ${focus.abandonedSessions}`,
  ];
}

function insightLines(items: readonly CoachInsightItem[]): string[] {
  return items.map(
    (i) => `- ${cleanText(i.type, 40)} about a ${cleanText(i.subjectKind, 20)} (${i.status})`,
  );
}

function moodLines(days: readonly CoachMoodDay[]): string[] {
  return [...days]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(
      (d) =>
        `- ${d.date}: mood ${avg(d.mood)}, energy ${avg(d.energy)}, stress ${avg(d.stress)} (1–5)`,
    );
}

function journalLines(items: readonly CoachJournalItem[]): string[] {
  return [...items]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, JOURNAL_ENTRY_MAX)
    .map((j) => {
      const title = j.title ? `${cleanText(j.title, NAME_MAX)}: ` : '';
      return `- ${j.date} ${title}${cleanText(j.body, JOURNAL_BODY_MAX)}`;
    });
}

function linesFor(source: AiContextSource, data: CoachContextData, today: string): string[] {
  switch (source) {
    case 'habits':
      return habitLines(data.habits ?? []);
    case 'tasksGoals':
      return tasksGoalsLines(data, today);
    case 'focus':
      return data.focus ? focusLines(data.focus) : [];
    case 'insights':
      return insightLines(data.insights ?? []);
    case 'mood':
      return moodLines(data.mood ?? []);
    case 'journal':
      return journalLines(data.journal ?? []);
  }
}

function render(
  sections: readonly AiContextSection[],
  window: CoachContextInput['window'],
): string {
  if (sections.length === 0) return '<user-data source="none">\n</user-data>';
  return sections
    .map((s) =>
      [
        `<user-data source="${s.source}" from="${window.from}" to="${window.to}">`,
        ...s.lines,
        ...(s.omitted ? [`- (${s.omitted} more not shown)`] : []),
        '</user-data>',
      ].join('\n'),
    )
    .join('\n');
}

/** Builds the coach context from the enabled sources (see the file comment for the rules). */
export function buildCoachContext(input: CoachContextInput): CoachContext {
  const budgetTokens = input.budgetTokens ?? AI_COACH_LIMITS.contextTokenBudget;
  const sections: AiContextSection[] = AI_CONTEXT_SOURCES.filter((s) => input.sources[s]).map(
    (source) => {
      const all = linesFor(source, input.data, input.window.to);
      const lines = all.slice(0, SECTION_ITEM_MAX);
      return { source, lines, omitted: all.length - lines.length };
    },
  );
  let text = render(sections, input.window);
  let truncated = sections.some((s) => s.omitted > 0);
  // Over budget: drop items from the lowest-priority section that still has some.
  while (estimateTokens(text) > budgetTokens) {
    const victim = [...sections].reverse().find((s) => s.lines.length > 0);
    if (!victim) break;
    victim.lines.pop();
    victim.omitted += 1;
    truncated = true;
    text = render(sections, input.window);
  }
  return { sections, text, estimatedTokens: estimateTokens(text), budgetTokens, truncated };
}
