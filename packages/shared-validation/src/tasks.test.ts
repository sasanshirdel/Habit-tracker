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
      startDate: null,
      dueDate: null,
      estimatedMinutes: null,
      actualMinutes: null,
      tags: [],
      checklist: [],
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
