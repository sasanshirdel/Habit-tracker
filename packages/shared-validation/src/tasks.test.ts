import { describe, expect, it } from 'vitest';
import {
  TASK_LIMITS,
  taskChecklistItemCreateSchema,
  taskChecklistItemUpdateSchema,
  taskChecklistOrderSchema,
  taskCreateSchema,
  taskExpectedVersionQuerySchema,
  taskListQuerySchema,
  taskRuleIssues,
  taskTagKey,
  taskTagRenameSchema,
  taskUpdateSchema,
  recurrencePreviewSchema,
  recurrenceRuleSchema,
  taskRemindersSchema,
  TASK_QUADRANT_VALUES,
  suggestsUrgent,
  taskQuadrantFlags,
  taskQuadrantOf,
} from './index.js';

const ID = '0196f0d2-6b6a-7c3e-9a51-2f1f1c0b9a10';

describe('task schemas (P4-04, ADR-0040)', () => {
  it('creates with defaults: todo, medium, no dates, no durations, no tags, empty checklist', () => {
    expect(taskCreateSchema.parse({ title: '  Write   report ' })).toEqual({
      title: 'Write report',
      notes: null,
      parentId: null,
      categoryId: null,
      goalId: null,
      status: 'todo',
      priority: 'medium',
      urgent: null,
      important: null,
      startDate: null,
      dueDate: null,
      estimatedMinutes: null,
      actualMinutes: null,
      tags: [],
      checklist: [],
      recurrence: null,
      reminders: [],
    });
  });

  it('accepts every status and priority; refuses others', () => {
    for (const status of ['todo', 'in_progress', 'completed', 'cancelled']) {
      expect(taskCreateSchema.safeParse({ title: 'T', status }).success, status).toBe(true);
    }
    for (const priority of ['low', 'medium', 'high', 'critical']) {
      expect(taskCreateSchema.safeParse({ title: 'T', priority }).success, priority).toBe(true);
    }
    expect(taskCreateSchema.safeParse({ title: 'T', status: 'archived' }).success).toBe(false);
    expect(taskCreateSchema.safeParse({ title: 'T', priority: 'urgent' }).success).toBe(false);
  });

  it('validates text, dates, durations and unknown fields', () => {
    const bad = (body: Record<string, unknown>) =>
      expect(
        taskCreateSchema.safeParse({ title: 'T', ...body }).success,
        JSON.stringify(body),
      ).toBe(false);
    bad({ title: '' });
    bad({ title: 'x'.repeat(201) });
    bad({ title: 'a\u202Eb' });
    bad({ notes: 'x'.repeat(5001) });
    bad({ startDate: '2026-02-30' });
    bad({ dueDate: '1999-12-31' });
    bad({ startDate: '2026-12-10', dueDate: '2026-12-09' });
    bad({ estimatedMinutes: 0 });
    bad({ estimatedMinutes: 1.5 });
    bad({ estimatedMinutes: TASK_LIMITS.minutesMax + 1 });
    bad({ actualMinutes: -1 });
    bad({ parentId: 'nope' });
    bad({ goalId: 'nope' });
    // P4-03: a subtask counts through its parent, so it cannot carry a goal of its own.
    bad({ parentId: ID, goalId: ID });
    expect(taskCreateSchema.safeParse({ title: 'T', goalId: ID }).success).toBe(true);
    expect(taskUpdateSchema.safeParse({ goalId: null }).success).toBe(true);
    expect(taskListQuerySchema.safeParse({ goalId: 'none' }).success).toBe(true);
    bad({ recurrence: 'daily' });
    const ok = taskCreateSchema.parse({
      title: 'T',
      notes: 'line 1\r\nline 2 ',
      startDate: '2026-12-01',
      dueDate: '2026-12-01',
      estimatedMinutes: 90,
      actualMinutes: 0,
    });
    expect(ok).toMatchObject({ notes: 'line 1\nline 2', estimatedMinutes: 90, actualMinutes: 0 });
    expect(taskCreateSchema.parse({ title: 'T', notes: '   ' }).notes).toBeNull();
  });

  it('tags: normalised, de-duplicated case-insensitively, at most 50', () => {
    const parsed = taskCreateSchema.parse({ title: 'T', tags: [' Work ', 'work', 'Deep  focus'] });
    expect(parsed.tags).toEqual(['Work', 'Deep focus']);
    expect(taskTagKey('Deep Focus')).toBe('deep focus');
    const many = Array.from({ length: 51 }, (_, i) => `t${i}`);
    expect(taskCreateSchema.safeParse({ title: 'T', tags: many }).success).toBe(false);
    expect(taskCreateSchema.safeParse({ title: 'T', tags: [''] }).success).toBe(false);
    expect(taskCreateSchema.safeParse({ title: 'T', tags: ['x'.repeat(41)] }).success).toBe(false);
    expect(taskTagRenameSchema.safeParse({ name: 'Home' }).success).toBe(true);
    expect(taskTagRenameSchema.safeParse({ name: '' }).success).toBe(false);
  });

  it('checklist: up to 100 items on create; item create, edit and order', () => {
    const items = Array.from({ length: 100 }, (_, i) => ({ title: `Step ${i}` }));
    expect(taskCreateSchema.parse({ title: 'T', checklist: items }).checklist[0]).toEqual({
      title: 'Step 0',
      done: false,
    });
    expect(
      taskCreateSchema.safeParse({ title: 'T', checklist: [...items, { title: 'x' }] }).success,
    ).toBe(false);
    expect(taskChecklistItemCreateSchema.parse({ title: ' Buy milk ' })).toEqual({
      title: 'Buy milk',
      done: false,
    });
    expect(taskChecklistItemUpdateSchema.safeParse({}).success).toBe(false);
    expect(taskChecklistItemUpdateSchema.safeParse({ expectedVersion: 2 }).success).toBe(false);
    expect(taskChecklistItemUpdateSchema.safeParse({ done: true }).success).toBe(true);
    expect(taskChecklistOrderSchema.safeParse({ itemIds: [ID, ID] }).success).toBe(false);
    expect(taskChecklistOrderSchema.safeParse({ itemIds: [ID] }).success).toBe(true);
  });

  it('updates: non-empty, nulls clear, parent fixed, dates checked when both sent', () => {
    expect(taskUpdateSchema.safeParse({}).success).toBe(false);
    expect(taskUpdateSchema.safeParse({ expectedVersion: 3 }).success).toBe(false);
    expect(taskUpdateSchema.safeParse({ parentId: ID }).success).toBe(false);
    expect(taskUpdateSchema.parse({ dueDate: null, tags: [] })).toEqual({
      dueDate: null,
      tags: [],
    });
    expect(
      taskUpdateSchema.safeParse({ startDate: '2026-12-10', dueDate: '2026-12-01' }).success,
    ).toBe(false);
    expect(taskRuleIssues({ startDate: '2026-12-10', dueDate: null })).toEqual([]);
    expect(taskRuleIssues({ startDate: '2026-12-10', dueDate: '2026-12-09' })[0]!.path).toEqual([
      'dueDate',
    ]);
  });

  it('list query: defaults, filters and bounds', () => {
    expect(taskListQuerySchema.parse({})).toEqual({ state: 'active', sort: 'priority' });
    expect(
      taskListQuerySchema.parse({
        parentId: 'none',
        categoryId: ID,
        q: ' report ',
        sort: 'due_date',
      }),
    ).toMatchObject({ parentId: 'none', categoryId: ID, q: 'report', sort: 'due_date' });
    expect(
      taskListQuerySchema.safeParse({ dueFrom: '2026-12-10', dueTo: '2026-12-01' }).success,
    ).toBe(false);
    expect(taskListQuerySchema.safeParse({ limit: '5' }).success).toBe(false);
    expect(taskListQuerySchema.safeParse({ q: 'x'.repeat(101) }).success).toBe(false);
    expect(taskExpectedVersionQuerySchema.parse({ expectedVersion: '4' })).toEqual({
      expectedVersion: 4,
    });
  });
});

describe('recurrence and reminder schemas (P4-05, ADR-0044)', () => {
  it('fills defaults and sorts day lists', () => {
    expect(recurrenceRuleSchema.parse({ frequency: 'weekly', weekdays: [5, 1, 3] })).toEqual({
      frequency: 'weekly',
      interval: 1,
      weekdays: [1, 3, 5],
      monthDays: null,
      ordinalWeekdays: null,
      month: null,
      weekStart: 'monday',
      calendar: 'gregorian',
      count: null,
      until: null,
    });
    expect(
      recurrenceRuleSchema.parse({
        frequency: 'monthly',
        monthDays: [-1, 15],
        calendar: 'solar_hijri',
      }).monthDays,
    ).toEqual([-1, 15]);
  });

  it.each([
    [{ frequency: 'weekly' }, 'weekdays'],
    [{ frequency: 'daily', weekdays: [1] }, 'weekdays'],
    [{ frequency: 'monthly' }, 'monthDays'],
    [
      { frequency: 'monthly', monthDays: [1], ordinalWeekdays: [{ weekday: 1, ordinal: 2 }] },
      'monthDays',
    ],
    [{ frequency: 'monthly', monthDays: [0] }, 'monthDays'],
    [{ frequency: 'monthly', ordinalWeekdays: [{ weekday: 8, ordinal: 1 }] }, 'ordinalWeekdays'],
    [{ frequency: 'yearly', monthDays: [1] }, 'month'],
    [{ frequency: 'daily', month: 2 }, 'month'],
    [{ frequency: 'daily', count: 3, until: '2027-01-01' }, 'until'],
    [{ frequency: 'daily', interval: 366 }, 'interval'],
    [{ frequency: 'weekly', weekdays: [1, 1] }, 'weekdays'],
    [{ frequency: 'hourly' }, 'frequency'],
  ])('refuses %j at %s', (input, path) => {
    const result = recurrenceRuleSchema.safeParse(input);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path[0])).toContain(path);
  });

  it('validates reminders: at most five, distinct, HH:MM', () => {
    expect(
      taskRemindersSchema.parse([
        { kind: 'before_due', daysBefore: 1, time: '20:00' },
        { kind: 'on_date', date: '2026-12-24', time: '08:30' },
      ]),
    ).toHaveLength(2);
    const r = (time: string) => ({ kind: 'before_due', daysBefore: 0, time });
    expect(taskRemindersSchema.safeParse([r('08:00'), r('08:00')]).success).toBe(false);
    expect(taskRemindersSchema.safeParse([r('8:00')]).success).toBe(false);
    expect(taskRemindersSchema.safeParse([r('24:00')]).success).toBe(false);
    expect(
      taskRemindersSchema.safeParse(['00:01', '00:02', '00:03', '00:04', '00:05', '00:06'].map(r))
        .success,
    ).toBe(false);
    expect(
      taskRemindersSchema.safeParse([{ kind: 'before_due', daysBefore: 31, time: '08:00' }])
        .success,
    ).toBe(false);
  });

  it('a repeating task needs a date; before-due reminders need a due date; subtasks do not repeat', () => {
    const daily = { frequency: 'daily' };
    const issues = (input: object) =>
      taskCreateSchema.safeParse({ title: 'T', ...input }).error?.issues.map((i) => i.path[0]);
    expect(issues({ recurrence: daily })).toEqual(['recurrence']);
    expect(issues({ recurrence: daily, startDate: '2026-12-01' })).toBeUndefined();
    expect(issues({ reminders: [{ kind: 'before_due', daysBefore: 0, time: '09:00' }] })).toEqual([
      'reminders',
    ]);
    expect(
      issues({ reminders: [{ kind: 'on_date', date: '2026-12-01', time: '09:00' }] }),
    ).toBeUndefined();
    expect(issues({ parentId: ID, recurrence: daily, dueDate: '2026-12-01' })).toEqual([
      'recurrence',
    ]);
    expect(taskRuleIssues({ startDate: null, dueDate: null, recurrence: daily })).toHaveLength(1);
    expect(taskUpdateSchema.safeParse({ recurrence: null }).success).toBe(true);
  });

  it('preview: 1..20 dates, default 5', () => {
    expect(
      recurrencePreviewSchema.parse({ rule: { frequency: 'daily' }, anchorDate: '2026-12-01' })
        .count,
    ).toBe(5);
    expect(
      recurrencePreviewSchema.safeParse({
        rule: { frequency: 'daily' },
        anchorDate: '2026-12-01',
        count: 21,
      }).success,
    ).toBe(false);
  });
});

describe('Eisenhower matrix (P4-08, ADR-0046)', () => {
  it('maps flags to quadrants and back; half a classification is no quadrant', () => {
    expect(taskQuadrantOf(true, true)).toBe('do_first');
    expect(taskQuadrantOf(false, true)).toBe('schedule');
    expect(taskQuadrantOf(true, false)).toBe('delegate');
    expect(taskQuadrantOf(false, false)).toBe('eliminate');
    expect(taskQuadrantOf(null, null)).toBeNull();
    expect(taskQuadrantOf(true, null)).toBeNull();
    for (const quadrant of TASK_QUADRANT_VALUES) {
      const flags = taskQuadrantFlags(quadrant);
      expect(taskQuadrantOf(flags.urgent, flags.important)).toBe(quadrant);
    }
    expect(taskQuadrantFlags(null)).toEqual({ urgent: null, important: null });
  });

  it('create defaults to unclassified and needs both flags or neither', () => {
    expect(taskCreateSchema.parse({ title: 'x' })).toMatchObject({ urgent: null, important: null });
    expect(taskCreateSchema.parse({ title: 'x', urgent: false, important: true })).toMatchObject({
      urgent: false,
      important: true,
    });
    expect(taskCreateSchema.safeParse({ title: 'x', urgent: true }).success).toBe(false);
    const half = taskCreateSchema.safeParse({ title: 'x', urgent: null, important: true });
    expect(half.success).toBe(false);
    expect(half.error?.issues[0]?.path).toEqual(['urgent']);
  });

  it('update takes one flag (checked on the merged task by the API) but not one null', () => {
    expect(taskUpdateSchema.parse({ urgent: true })).toEqual({ urgent: true });
    expect(taskUpdateSchema.parse({ urgent: null, important: null })).toEqual({
      urgent: null,
      important: null,
    });
    expect(taskUpdateSchema.safeParse({ urgent: true, important: null }).success).toBe(false);
    expect(taskRuleIssues({ urgent: true, important: undefined })).toEqual([]);
    expect(taskRuleIssues({ urgent: false, important: null })[0]?.path).toEqual(['important']);
  });

  it('list filter: a quadrant or unclassified', () => {
    for (const quadrant of [...TASK_QUADRANT_VALUES, 'unclassified']) {
      expect(taskListQuerySchema.parse({ quadrant }).quadrant).toBe(quadrant);
    }
    expect(taskListQuerySchema.safeParse({ quadrant: 'urgent' }).success).toBe(false);
  });

  it('suggests urgent when due within two days (overdue included), never without a due date', () => {
    expect(suggestsUrgent(null, '2026-12-30')).toBe(false);
    expect(suggestsUrgent('2026-12-29', '2026-12-30')).toBe(true);
    expect(suggestsUrgent('2026-12-30', '2026-12-30')).toBe(true);
    expect(suggestsUrgent('2027-01-01', '2026-12-30')).toBe(true);
    expect(suggestsUrgent('2027-01-02', '2026-12-30')).toBe(false);
  });
});
