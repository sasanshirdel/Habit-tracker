import type { HabitActivityItem, HabitNote, Paginated } from '@habit/shared-types';
import { HABIT_LIMITS, HABIT_NOTES_MAX_PER_HABIT } from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import {
  activityQuerySchema,
  habitActivityItemSchema,
  habitActivityListSchema,
  habitNoteListSchema,
  habitNoteSchema,
  noteCreateBodySchema,
  noteUpdateBodySchema,
} from './habit-detail.schemas.js';

// Contracts of the habit detail routes (P3-09, ADR-0037): the OpenAPI schemas describe the shared
// types, and the request rules are the shared ones.
describe('habit detail contracts (P3-09, ADR-0037)', () => {
  it('response schemas mirror @habit/shared-types', () => {
    expectTypeOf<z.output<typeof habitNoteSchema>>().toEqualTypeOf<HabitNote>();
    expectTypeOf<z.output<typeof habitNoteListSchema>>().toEqualTypeOf<Paginated<HabitNote>>();
    expectTypeOf<z.output<typeof habitActivityItemSchema>>().toEqualTypeOf<HabitActivityItem>();
    expectTypeOf<z.output<typeof habitActivityListSchema>>().toEqualTypeOf<
      Paginated<HabitActivityItem>
    >();
  });

  it('a note body is trimmed, kept multi-line and bounded; its day is optional', () => {
    expect(noteCreateBodySchema.parse({ body: '  line one\r\nline two  ' })).toEqual({
      body: 'line one\nline two',
      localDate: null,
    });
    expect(noteCreateBodySchema.safeParse({ body: '   ' }).success).toBe(false);
    expect(
      noteCreateBodySchema.safeParse({ body: 'x'.repeat(HABIT_LIMITS.noteMaxLength + 1) }).success,
    ).toBe(false);
    expect(noteCreateBodySchema.safeParse({ body: 'a\u202Eb' }).success).toBe(false);
    expect(noteCreateBodySchema.safeParse({ body: 'ok', localDate: '2026-02-30' }).success).toBe(
      false,
    );
    expect(noteCreateBodySchema.safeParse({ body: 'ok', extra: 1 }).success).toBe(false);
  });

  it('an edit changes at least one field', () => {
    expect(noteUpdateBodySchema.safeParse({}).success).toBe(false);
    expect(noteUpdateBodySchema.safeParse({ expectedVersion: 1 }).success).toBe(false);
    expect(noteUpdateBodySchema.safeParse({ localDate: null }).success).toBe(true);
    expect(noteUpdateBodySchema.safeParse({ body: 'new', expectedVersion: 2 }).success).toBe(true);
  });

  it('lists take the shared pagination; the per-habit note cap is bounded', () => {
    expect(activityQuerySchema.parse({})).toEqual({ limit: 20 });
    expect(activityQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(activityQuerySchema.safeParse({ sort: 'at' }).success).toBe(false);
    expect(HABIT_NOTES_MAX_PER_HABIT).toBeGreaterThan(0);
  });
});
