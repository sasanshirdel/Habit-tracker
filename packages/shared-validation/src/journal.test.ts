import { describe, expect, it } from 'vitest';
import {
  journalCalendarQuerySchema,
  journalEntryCreateSchema,
  journalEntryListQuerySchema,
  journalEntryUpdateSchema,
} from './journal.js';

// Input rules of the journal (P5-03, ADR-0051).
describe('journal input rules', () => {
  it('fills create defaults and normalises blank title / body', () => {
    expect(journalEntryCreateSchema.parse({ entryDate: '2026-12-01', title: '  ' })).toEqual({
      entryDate: '2026-12-01',
      title: null,
      body: '',
      mood: null,
      tags: [],
    });
    const parsed = journalEntryCreateSchema.parse({
      entryDate: '2026-12-01',
      body: 'line 1\r\nline 2 ',
      mood: 3,
      tags: ['Work', 'work', 'سفر'],
    });
    expect(parsed.body).toBe('line 1\nline 2');
    expect(parsed.tags).toEqual(['Work', 'سفر']);
  });

  it('refuses a long body, a bad mood, too many tags and control characters', () => {
    const base = { entryDate: '2026-12-01' };
    expect(journalEntryCreateSchema.safeParse({ ...base, body: 'x'.repeat(20_001) }).success).toBe(
      false,
    );
    expect(journalEntryCreateSchema.safeParse({ ...base, mood: 6 }).success).toBe(false);
    expect(
      journalEntryCreateSchema.safeParse({
        ...base,
        tags: Array.from({ length: 21 }, (_, i) => `t${i}`),
      }).success,
    ).toBe(false);
    expect(journalEntryCreateSchema.safeParse({ ...base, title: 'a\u0007b' }).success).toBe(false);
  });

  it('requires expectedVersion on an edit', () => {
    expect(journalEntryUpdateSchema.safeParse({ body: 'x' }).success).toBe(false);
    expect(journalEntryUpdateSchema.parse({ expectedVersion: 2, mood: null })).toEqual({
      expectedVersion: 2,
      mood: null,
    });
  });

  it('checks list and calendar ranges', () => {
    expect(journalEntryListQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(
      journalEntryListQuerySchema.safeParse({ from: '2026-12-02', to: '2026-12-01' }).success,
    ).toBe(false);
    expect(journalEntryListQuerySchema.safeParse({ q: 'x'.repeat(201) }).success).toBe(false);
    expect(
      journalCalendarQuerySchema.safeParse({ from: '2026-01-01', to: '2026-04-02' }).success,
    ).toBe(true);
    expect(
      journalCalendarQuerySchema.safeParse({ from: '2026-01-01', to: '2026-04-03' }).success,
    ).toBe(false);
  });
});
