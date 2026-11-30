import { recurrenceRuleSchema } from '@habit/shared-validation';
import { sameRule, toTaskRecurrence } from './task-recurrence.js';
import { HttpStatus } from '@nestjs/common';
import {
  API_ERROR_CODES,
  TASK_DELETED_RESTORE_DAYS,
  TASK_LIST_STATES,
  TASK_PRIORITIES,
  TASK_QUADRANT_FILTERS,
  TASK_QUADRANTS,
  TASK_SORTS,
  TASK_URGENCY_HINT_DAYS,
  TASK_STATUSES,
  TASK_TAGS_PER_TASK_MAX,
  TASK_CHECKLIST_MAX,
  type Task,
  type TaskList,
  type TaskTag,
  type TaskTagList,
} from '@habit/shared-types';
import {
  TASK_LIMITS,
  TASK_LIST_STATE_VALUES,
  TASK_PRIORITY_VALUES,
  TASK_QUADRANT_FILTER_VALUES,
  TASK_QUADRANT_VALUES,
  TASK_SORT_VALUES,
  URGENCY_HINT_DAYS,
  TASK_STATUS_VALUES,
} from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { applyTaskStatus, subtaskCountsByParent, toTask } from './task-mappers.js';
import { TASK_PURGE_SCHEDULE, TASK_SCHEDULES } from './task-purge.js';
import {
  TASK_DELETED_RESTORE_MS,
  TaskNotFoundError,
  TaskWriteError,
  escapeLike,
} from './task.service.js';
import { toTasksApiError } from './tasks-api.errors.js';
import { quadrantWhere } from './task.service.js';
import { taskListSchema, taskSchema, taskTagListSchema, taskTagSchema } from './tasks.schemas.js';

const ID = '0196f0d2-6b6a-7c3e-9a51-2f1f1c0b9a10';

describe('tasks (P4-04, ADR-0040)', () => {
  it('response schemas mirror @habit/shared-types; value lists and caps agree', () => {
    expectTypeOf<z.output<typeof taskSchema>>().toEqualTypeOf<Task>();
    expectTypeOf<z.output<typeof taskListSchema>>().toEqualTypeOf<TaskList>();
    expectTypeOf<z.output<typeof taskTagSchema>>().toEqualTypeOf<TaskTag>();
    expectTypeOf<z.output<typeof taskTagListSchema>>().toEqualTypeOf<TaskTagList>();
    expect([...TASK_STATUS_VALUES]).toEqual([...TASK_STATUSES]);
    expect([...TASK_PRIORITY_VALUES]).toEqual([...TASK_PRIORITIES]);
    expect([...TASK_LIST_STATE_VALUES]).toEqual([...TASK_LIST_STATES]);
    expect([...TASK_SORT_VALUES]).toEqual([...TASK_SORTS]);
    expect([...TASK_QUADRANT_VALUES]).toEqual([...TASK_QUADRANTS]);
    expect([...TASK_QUADRANT_FILTER_VALUES]).toEqual([...TASK_QUADRANT_FILTERS]);
    expect(URGENCY_HINT_DAYS).toBe(TASK_URGENCY_HINT_DAYS);
    expect(TASK_LIMITS.tagsPerTaskMax).toBe(TASK_TAGS_PER_TASK_MAX);
    expect(TASK_LIMITS.checklistMax).toBe(TASK_CHECKLIST_MAX);
  });

  it('status rules: completedAt follows completed; every transition allowed', () => {
    const now = new Date('2026-12-01T10:00:00.000Z');
    const earlier = new Date('2026-11-01T10:00:00.000Z');
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        const before = { status: from, completedAt: from === 'completed' ? earlier : null };
        const after = applyTaskStatus(before, to, now);
        expect(after.status).toBe(to);
        if (from === to) expect(after).toBe(before);
        else expect(after.completedAt).toEqual(to === 'completed' ? now : null);
      }
    }
  });

  it('maps rows: local dates, tags by name, checklist in order, subtask counts', () => {
    const row = {
      id: ID,
      userId: ID,
      parentId: null,
      categoryId: null,
      title: 'Write',
      notes: null,
      status: 'in_progress',
      priority: 'high',
      urgent: true,
      important: false,
      startDate: new Date('2026-12-01T00:00:00.000Z'),
      dueDate: new Date('2026-12-05T00:00:00.000Z'),
      estimatedMinutes: 90,
      actualMinutes: null,
      completedAt: null,
      version: 2,
      archivedAt: null,
      deletedAt: null,
      recurrenceSeries: null,
      recurrenceDate: null,
      reminders: [],
      createdAt: new Date('2026-12-01T06:00:00.000Z'),
      updatedAt: new Date('2026-12-01T07:00:00.000Z'),
      tagLinks: [
        { tag: { id: 'b', name: 'Work', nameKey: 'work' } },
        { tag: { id: 'a', name: 'admin', nameKey: 'admin' } },
      ],
      checklist: [{ id: 'c1', title: 'Outline', done: true }],
    };
    const counts = subtaskCountsByParent([
      { parentId: ID, status: 'completed', _count: { _all: 2 } },
      { parentId: ID, status: 'todo', _count: { _all: 3 } },
      { parentId: null, status: 'todo', _count: { _all: 9 } },
    ]);
    expect(toTask(row as never, counts.get(ID))).toMatchObject({
      startDate: '2026-12-01',
      dueDate: '2026-12-05',
      estimatedMinutes: 90,
      urgent: true,
      important: false,
      quadrant: 'delegate',
      tags: [
        { id: 'a', name: 'admin' },
        { id: 'b', name: 'Work' },
      ],
      checklist: [{ id: 'c1', title: 'Outline', done: true }],
      subtasks: { total: 5, completed: 2 },
      createdAt: '2026-12-01T06:00:00.000Z',
    });
    expect(toTask({ ...row, tagLinks: [], checklist: [] } as never).subtasks).toEqual({
      total: 0,
      completed: 0,
    });
  });

  it('quadrant filter (P4-08): each quadrant is its two flags, unclassified is both null', () => {
    expect(quadrantWhere('do_first')).toEqual({ urgent: true, important: true });
    expect(quadrantWhere('schedule')).toEqual({ urgent: false, important: true });
    expect(quadrantWhere('delegate')).toEqual({ urgent: true, important: false });
    expect(quadrantWhere('eliminate')).toEqual({ urgent: false, important: false });
    expect(quadrantWhere('unclassified')).toEqual({ urgent: null, important: null });
  });

  it('maps domain errors onto the envelope', () => {
    const notFound = toTasksApiError(new TaskNotFoundError()) as ApiException;
    expect([notFound.getStatus(), notFound.code]).toEqual([HttpStatus.NOT_FOUND, 'NOT_FOUND']);
    for (const what of ['parent', 'category', 'checklist_item', 'tag'] as const) {
      expect((toTasksApiError(new TaskNotFoundError(what)) as ApiException).getStatus()).toBe(404);
    }
    for (const code of [
      'TASK_ARCHIVED',
      'VERSION_CONFLICT',
      'CONFLICT',
      'ORDER_MISMATCH',
      'TAG_NAME_TAKEN',
    ] as const) {
      const mapped = toTasksApiError(new TaskWriteError(code, 'x')) as ApiException;
      expect([mapped.getStatus(), mapped.code]).toEqual([HttpStatus.CONFLICT, code]);
    }
    const invalid = toTasksApiError(
      new TaskWriteError('INVALID_INPUT', 'x', { issues: [] }),
    ) as ApiException;
    expect([invalid.getStatus(), invalid.code]).toEqual([
      HttpStatus.BAD_REQUEST,
      'VALIDATION_FAILED',
    ]);
    const other = new Error('boom');
    expect(toTasksApiError(other)).toBe(other);
    expect(API_ERROR_CODES).toEqual(expect.arrayContaining(['TASK_ARCHIVED', 'TAG_NAME_TAKEN']));
  });

  it('search text is matched literally (LIKE wildcards escaped)', () => {
    expect(escapeLike('50%_off')).toBe('50\\%\\_off');
    expect(escapeLike('a\\b')).toBe('a\\\\b');
    expect(escapeLike('plain')).toBe('plain');
  });

  it('purge: 30-day window, daily schedule', () => {
    expect(TASK_DELETED_RESTORE_DAYS).toBe(30);
    expect(TASK_DELETED_RESTORE_MS).toBe(30 * 86_400_000);
    expect(TASK_SCHEDULES).toEqual([TASK_PURGE_SCHEDULE]);
    expect(TASK_PURGE_SCHEDULE).toMatchObject({
      id: 'tasks.deleted-purge-daily',
      cron: '35 23 * * *',
    });
  });

  it('maps a recurrence series: active only for the latest occurrence of an open series', () => {
    const rule = recurrenceRuleSchema.parse({ frequency: 'weekly', weekdays: [1, 4] });
    const series = {
      id: ID,
      userId: ID,
      rule,
      anchorDate: new Date(Date.UTC(2026, 11, 7)),
      latestDate: new Date(Date.UTC(2026, 11, 10)),
      stoppedAt: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    expect(toTaskRecurrence(series, new Date(Date.UTC(2026, 11, 10)))).toEqual({
      seriesId: ID,
      rule,
      anchorDate: '2026-12-07',
      occurrenceDate: '2026-12-10',
      active: true,
      nextOccurrenceDate: '2026-12-14',
      rrule: 'FREQ=WEEKLY;BYDAY=MO,TH',
    });
    expect(toTaskRecurrence(series, new Date(Date.UTC(2026, 11, 7)))).toMatchObject({
      active: false,
      nextOccurrenceDate: null,
    });
    expect(
      toTaskRecurrence({ ...series, stoppedAt: new Date() }, new Date(Date.UTC(2026, 11, 10))),
    ).toMatchObject({ active: false });
    expect(
      toTaskRecurrence(
        { ...series, rule: { ...rule, count: 2 } },
        new Date(Date.UTC(2026, 11, 10)),
      ),
    ).toMatchObject({ active: false, nextOccurrenceDate: null });
    expect(toTaskRecurrence(null, null)).toBeNull();
    expect(sameRule(rule, { ...rule })).toBe(true);
    expect(sameRule(rule, { ...rule, interval: 2 })).toBe(false);
  });
});
