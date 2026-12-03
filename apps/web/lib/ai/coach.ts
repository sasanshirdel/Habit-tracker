import type { AiErrorDetails, AiToolAction } from '@habit/shared-types';
import { AI_COACH_LIMITS } from '@habit/shared-types';
import { isApiError } from '@/lib/api/errors';

/**
 * Pure helpers of the AI coach screen (backlog P7-05, ADR-0065): which error state a failed call
 * shows, when Enter sends, where an executed action links to, how long a proposal stays open, and
 * the "markdown-lite" reading of an answer. No React, no I/O, so they are unit-tested directly.
 */

/** What a failed coach call shows the user (`settings` adds a link to Settings → AI coach). */
export type CoachErrorInfo =
  | { kind: 'quota'; resetsAt: string | null }
  | { kind: 'rate'; seconds: number }
  | { kind: 'unavailable' }
  | { kind: 'budget' }
  | { kind: 'disabled' }
  | { kind: 'sourceOff' }
  | { kind: 'invalid' }
  | { kind: 'conversationCap'; max: number }
  | { kind: 'messageCap'; max: number }
  | { kind: 'blocked' }
  | { kind: 'expired' }
  | { kind: 'applied' }
  | { kind: 'other'; error: unknown };

function detailsOf(error: { details: unknown }): AiErrorDetails & { reason?: string } {
  return error.details && typeof error.details === 'object'
    ? (error.details as AiErrorDetails & { reason?: string })
    : {};
}

/** Maps an error of the coach's API calls (ADR-0062, ADR-0063, ADR-0064) onto a screen state. */
export function coachErrorInfo(error: unknown): CoachErrorInfo {
  if (!isApiError(error)) return { kind: 'other', error };
  const details = detailsOf(error);
  switch (error.code) {
    case 'AI_QUOTA_EXCEEDED':
      return { kind: 'quota', resetsAt: details.resetsAt ?? null };
    case 'AI_RATE_LIMITED':
      return {
        kind: 'rate',
        seconds: Math.max(0, details.retryAfterSeconds ?? error.retryAfterSeconds ?? 0),
      };
    case 'AI_UNAVAILABLE':
      return { kind: 'unavailable' };
    case 'AI_BUDGET_EXHAUSTED':
      return { kind: 'budget' };
    case 'AI_DISABLED':
      return details.reason === 'source_disabled' ? { kind: 'sourceOff' } : { kind: 'disabled' };
    case 'AI_INVALID_OUTPUT':
      return { kind: 'invalid' };
    case 'AI_CONTENT_BLOCKED':
      return { kind: 'blocked' };
    case 'CONFLICT':
      if (details.reason === 'conversation_limit') {
        return { kind: 'conversationCap', max: AI_COACH_LIMITS.conversationsMax };
      }
      if (details.reason === 'message_limit') {
        return { kind: 'messageCap', max: AI_COACH_LIMITS.messagesPerConversationMax };
      }
      if (details.reason === 'expired') return { kind: 'expired' };
      if (details.reason === 'already_applied') return { kind: 'applied' };
      return { kind: 'other', error };
    default:
      return { kind: 'other', error };
  }
}

/** The subset of a keyboard event `shouldSend` reads (React's and the DOM's both fit). */
export interface SendKeyEvent {
  key: string;
  shiftKey: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  /** `true` while an input method (Persian, CJK…) is composing; Enter then picks a candidate. */
  isComposing?: boolean;
  /** 229 = the key went to the input method (Safari reports composition this way). */
  keyCode?: number;
}

/** Enter sends; Shift+Enter (and any Enter that an input method is composing) adds a new line. */
export function shouldSend(event: SendKeyEvent): boolean {
  if (event.key !== 'Enter') return false;
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  return true;
}

/** Locale-less app route of what an executed action created, or `null` when there is none. */
export function toolActionHref(action: AiToolAction): string | null {
  if (action.status !== 'executed' || !action.result) return null;
  const input = action.input;
  switch (action.result.type) {
    case 'task':
      return '/tasks';
    case 'habit':
      return `/habits/${action.result.id}`;
    case 'check_in':
      return typeof input.habitId === 'string' ? `/habits/${input.habitId}` : '/habits';
    case 'planner_block':
      return typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date)
        ? `/planner?view=day&date=${input.date}`
        : '/planner';
    default:
      return null;
  }
}

/**
 * The status the card shows: a proposal past its `expiresAt` is shown as expired at once (the API
 * marks it so on the next read and refuses a confirm with 409 `expired`).
 */
export function effectiveStatus(action: AiToolAction, now: number): AiToolAction['status'] {
  if (action.status === 'proposed' && Date.parse(action.expiresAt) <= now) return 'expired';
  return action.status;
}

/** Whole minutes left before a proposal expires (0 in its last minute), or `null` once past. */
export function minutesLeft(action: AiToolAction, now: number): number | null {
  const left = Date.parse(action.expiresAt) - now;
  return left > 0 ? Math.floor(left / 60_000) : null;
}

/** One block of an answer: a paragraph or a bullet list, each a run of plain and bold pieces. */
export type RichPiece = { text: string; bold: boolean };
export type RichBlock =
  { type: 'paragraph'; lines: RichPiece[][] } | { type: 'list'; items: RichPiece[][] };

const BULLET = /^\s*(?:[-*•]|\d{1,3}[.)])\s+/u;

/** `**bold**` runs of one line; an unpaired `**` stays as text. */
export function inlinePieces(line: string): RichPiece[] {
  const pieces: RichPiece[] = [];
  const pattern = /\*\*([^*\n]+?)\*\*/g;
  let last = 0;
  for (const match of line.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (at > last) pieces.push({ text: line.slice(last, at), bold: false });
    pieces.push({ text: match[1]!, bold: true });
    last = at + match[0].length;
  }
  if (last < line.length) pieces.push({ text: line.slice(last), bold: false });
  return pieces;
}

/**
 * "Markdown-lite" (ADR-0065): blank lines split paragraphs, `- `/`* `/`1. ` lines are list items,
 * `**text**` is bold. Everything else is literal text; React escapes it, nothing is HTML.
 */
export function parseRich(text: string): RichBlock[] {
  const blocks: RichBlock[] = [];
  for (const chunk of text.replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const lines = chunk.split('\n').filter((l) => l.trim() !== '');
    if (lines.length === 0) continue;
    let paragraph: RichPiece[][] = [];
    let list: RichPiece[][] = [];
    const flush = () => {
      if (paragraph.length) blocks.push({ type: 'paragraph', lines: paragraph });
      if (list.length) blocks.push({ type: 'list', items: list });
      paragraph = [];
      list = [];
    };
    for (const line of lines) {
      if (BULLET.test(line)) {
        if (paragraph.length) {
          blocks.push({ type: 'paragraph', lines: paragraph });
          paragraph = [];
        }
        list.push(inlinePieces(line.replace(BULLET, '')));
      } else {
        if (list.length) {
          blocks.push({ type: 'list', items: list });
          list = [];
        }
        paragraph.push(inlinePieces(line));
      }
    }
    flush();
  }
  return blocks;
}
