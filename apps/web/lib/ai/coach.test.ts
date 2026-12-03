import type { AiToolAction } from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import {
  coachErrorInfo,
  effectiveStatus,
  minutesLeft,
  parseRich,
  shouldSend,
  toolActionHref,
} from './coach';

// Backlog P7-05 (ADR-0065): the pure helpers of the coach screen.

const NOW = Date.parse('2030-01-07T10:00:00Z');
const action = (over: Partial<AiToolAction> = {}): AiToolAction => ({
  id: 'a1',
  conversationId: 'c1',
  messageId: 'm1',
  tool: 'create_task',
  risk: 'write',
  status: 'proposed',
  input: { title: 'Buy milk' },
  preview: { en: 'Create task “Buy milk”', fa: 'ساخت کار «Buy milk»' },
  result: null,
  errorCode: null,
  expiresAt: '2030-01-07T10:15:00Z',
  decidedAt: null,
  executedAt: null,
  createdAt: '2030-01-07T10:00:00Z',
  ...over,
});

describe('coachErrorInfo', () => {
  it('maps the AI error codes to their screen states', () => {
    expect(
      coachErrorInfo(
        new ApiError('AI_QUOTA_EXCEEDED', 'x', {
          status: 429,
          details: { limit: 'daily_requests', resetsAt: '2030-01-08T00:00:00Z' },
        }),
      ),
    ).toEqual({ kind: 'quota', resetsAt: '2030-01-08T00:00:00Z' });
    expect(coachErrorInfo(new ApiError('AI_QUOTA_EXCEEDED', 'x'))).toEqual({
      kind: 'quota',
      resetsAt: null,
    });
    expect(
      coachErrorInfo(new ApiError('AI_RATE_LIMITED', 'x', { details: { retryAfterSeconds: 12 } })),
    ).toEqual({ kind: 'rate', seconds: 12 });
    expect(coachErrorInfo(new ApiError('AI_RATE_LIMITED', 'x', { retryAfterSeconds: 7 }))).toEqual({
      kind: 'rate',
      seconds: 7,
    });
    expect(coachErrorInfo(new ApiError('AI_UNAVAILABLE', 'x')).kind).toBe('unavailable');
    expect(coachErrorInfo(new ApiError('AI_BUDGET_EXHAUSTED', 'x')).kind).toBe('budget');
    expect(coachErrorInfo(new ApiError('AI_DISABLED', 'x')).kind).toBe('disabled');
    expect(coachErrorInfo(new ApiError('AI_CONTENT_BLOCKED', 'x')).kind).toBe('blocked');
  });

  it('maps the AI planning errors (P7-06)', () => {
    expect(
      coachErrorInfo(new ApiError('AI_DISABLED', 'x', { details: { reason: 'source_disabled' } }))
        .kind,
    ).toBe('sourceOff');
    expect(coachErrorInfo(new ApiError('AI_INVALID_OUTPUT', 'x')).kind).toBe('invalid');
    expect(
      coachErrorInfo(new ApiError('CONFLICT', 'x', { details: { reason: 'already_applied' } }))
        .kind,
    ).toBe('applied');
  });

  it('maps the conversation caps and an expired proposal (409)', () => {
    const conflict = (reason: string) =>
      coachErrorInfo(new ApiError('CONFLICT', 'x', { status: 409, details: { reason } }));
    expect(conflict('conversation_limit')).toEqual({ kind: 'conversationCap', max: 200 });
    expect(conflict('message_limit')).toEqual({ kind: 'messageCap', max: 200 });
    expect(conflict('expired')).toEqual({ kind: 'expired' });
    expect(conflict('already_decided').kind).toBe('other');
  });

  it('leaves anything else to the generic API messages', () => {
    const error = new ApiError('NETWORK_ERROR', 'x');
    expect(coachErrorInfo(error)).toEqual({ kind: 'other', error });
    expect(coachErrorInfo('boom')).toEqual({ kind: 'other', error: 'boom' });
  });
});

describe('shouldSend (Enter, Shift+Enter and input-method composition)', () => {
  it('sends on a plain Enter only', () => {
    expect(shouldSend({ key: 'Enter', shiftKey: false })).toBe(true);
    expect(shouldSend({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(shouldSend({ key: 'Enter', shiftKey: false, ctrlKey: true })).toBe(false);
    expect(shouldSend({ key: 'a', shiftKey: false })).toBe(false);
  });

  it('never sends while an input method is composing (Persian / IME)', () => {
    expect(shouldSend({ key: 'Enter', shiftKey: false, isComposing: true })).toBe(false);
    expect(shouldSend({ key: 'Enter', shiftKey: false, keyCode: 229 })).toBe(false);
    expect(shouldSend({ key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 })).toBe(
      true,
    );
  });
});

describe('tool action helpers', () => {
  it('links an executed action to what it created', () => {
    expect(toolActionHref(action())).toBeNull();
    const done = { status: 'executed' as const };
    expect(toolActionHref(action({ ...done, result: { type: 'task', id: 't1' } }))).toBe('/tasks');
    expect(
      toolActionHref(
        action({ ...done, tool: 'create_habit', result: { type: 'habit', id: 'h1' } }),
      ),
    ).toBe('/habits/h1');
    expect(
      toolActionHref(
        action({
          ...done,
          tool: 'log_habit_check_in',
          input: { habitId: 'h2' },
          result: { type: 'check_in', id: 'x' },
        }),
      ),
    ).toBe('/habits/h2');
    expect(
      toolActionHref(
        action({
          ...done,
          tool: 'schedule_planner_block',
          input: { date: '2030-01-09' },
          result: { type: 'planner_block', id: 'b' },
        }),
      ),
    ).toBe('/planner?view=day&date=2030-01-09');
  });

  it('shows a proposal past its expiry as expired, with the minutes left before', () => {
    expect(effectiveStatus(action(), NOW)).toBe('proposed');
    expect(minutesLeft(action(), NOW)).toBe(15);
    expect(minutesLeft(action(), NOW + 14.5 * 60_000)).toBe(0);
    expect(effectiveStatus(action(), NOW + 15 * 60_000)).toBe('expired');
    expect(minutesLeft(action(), NOW + 15 * 60_000)).toBeNull();
    expect(effectiveStatus(action({ status: 'executed' }), NOW + 60 * 60_000)).toBe('executed');
  });
});

describe('parseRich (markdown-lite)', () => {
  it('splits paragraphs and bullet lists and reads **bold**', () => {
    expect(parseRich('Hello **you**.\n\n- one\n- two **2**\nafter')).toEqual([
      {
        type: 'paragraph',
        lines: [
          [
            { text: 'Hello ', bold: false },
            { text: 'you', bold: true },
            { text: '.', bold: false },
          ],
        ],
      },
      {
        type: 'list',
        items: [
          [{ text: 'one', bold: false }],
          [
            { text: 'two ', bold: false },
            { text: '2', bold: true },
          ],
        ],
      },
      { type: 'paragraph', lines: [[{ text: 'after', bold: false }]] },
    ]);
  });

  it('keeps markup and HTML as literal text', () => {
    const [block] = parseRich('<img src=x onerror=alert(1)> **open');
    expect(block).toEqual({
      type: 'paragraph',
      lines: [[{ text: '<img src=x onerror=alert(1)> **open', bold: false }]],
    });
  });
});
