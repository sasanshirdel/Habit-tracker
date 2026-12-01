import { describe, expect, it } from 'vitest';
import {
  captureConvertSchema,
  captureCreateSchema,
  captureListQuerySchema,
  captureUpdateSchema,
  splitCaptureForTask,
} from './captures.js';

// Input rules of quick capture (P5-04, ADR-0052).
describe('capture input rules', () => {
  it('trims the text, keeps line breaks and refuses blank, long or control text', () => {
    expect(captureCreateSchema.parse({ text: '  buy milk\r\nand bread ' })).toEqual({
      text: 'buy milk\nand bread',
    });
    expect(captureCreateSchema.parse({ text: 'یادداشت\u200cها' }).text).toBe('یادداشت\u200cها');
    expect(captureCreateSchema.safeParse({ text: '   ' }).success).toBe(false);
    expect(captureCreateSchema.safeParse({ text: 'x'.repeat(2001) }).success).toBe(false);
    expect(captureCreateSchema.safeParse({ text: 'x'.repeat(2000) }).success).toBe(true);
    expect(captureCreateSchema.safeParse({ text: 'a\u0007b' }).success).toBe(false);
    expect(captureCreateSchema.safeParse({ text: 'a', extra: 1 }).success).toBe(false);
  });

  it('needs expectedVersion to edit', () => {
    expect(captureUpdateSchema.safeParse({ text: 'x' }).success).toBe(false);
    expect(captureUpdateSchema.parse({ text: 'x', expectedVersion: 2 })).toEqual({
      text: 'x',
      expectedVersion: 2,
    });
  });

  it('converts to a task or a journal entry with kind-specific overrides', () => {
    expect(captureConvertSchema.parse({ kind: 'task' })).toEqual({ kind: 'task', overrides: {} });
    expect(
      captureConvertSchema.parse({
        kind: 'task',
        expectedVersion: 1,
        overrides: { dueDate: '2026-12-02', priority: 'high' },
      }),
    ).toMatchObject({ overrides: { dueDate: '2026-12-02', priority: 'high' } });
    expect(
      captureConvertSchema.parse({ kind: 'journal', overrides: { entryDate: '2026-12-01' } }),
    ).toMatchObject({ kind: 'journal', overrides: { entryDate: '2026-12-01' } });
    expect(
      captureConvertSchema.safeParse({ kind: 'journal', overrides: { priority: 'high' } }).success,
    ).toBe(false);
    expect(captureConvertSchema.safeParse({ kind: 'habit' }).success).toBe(false);
  });

  it('lists the inbox by default', () => {
    expect(captureListQuerySchema.parse({})).toEqual({ limit: 50, status: 'inbox' });
    expect(captureListQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
  });

  it('splits a capture into a task title (first line) and notes (the rest)', () => {
    expect(splitCaptureForTask('Call the bank')).toEqual({ title: 'Call the bank', notes: null });
    expect(splitCaptureForTask('\n  Call   the bank \nabout the card\n\nthanks')).toEqual({
      title: 'Call the bank',
      notes: 'about the card\n\nthanks',
    });
    const long = 'ب'.repeat(250);
    const split = splitCaptureForTask(`${long}\nmore`);
    expect(Array.from(split.title)).toHaveLength(200);
    expect(split.title.endsWith('…')).toBe(true);
    expect(split.notes).toBe(`${long}\nmore`);
  });
});
