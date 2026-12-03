import { toolSpec } from '@habit/ai';
import {
  AI_TOOL_LIMITS,
  AI_TOOL_NAMES,
  type AiContextSource,
  type AiToolAction,
  type AiToolActionList,
} from '@habit/shared-types';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { aiToolActionListSchema, aiToolActionSchema } from './ai-coach.schemas.js';
import { errorCodeOf, toToolAction } from './ai-tool-actions.service.js';
import { AI_TOOL_REGISTRY, faDigits, isAiToolName, offeredTools } from './ai-tools.registry.js';

// Unit (backlog P7-04, ADR-0064): the tool allowlist — names, risk classes, data-source gates,
// argument schemas, bilingual previews — and the action mapping.

const all = (on: boolean) => () => on;
const only =
  (...sources: AiContextSource[]) =>
  (source: AiContextSource) =>
    sources.includes(source);

describe('AI tool registry', () => {
  it('is exactly the allowlist, sorted, each tool named as registered', () => {
    expect(Object.keys(AI_TOOL_REGISTRY)).toEqual([...AI_TOOL_NAMES]);
    for (const [name, def] of Object.entries(AI_TOOL_REGISTRY)) {
      expect(def.tool.name).toBe(name);
      expect(isAiToolName(name)).toBe(true);
    }
    expect(isAiToolName('delete_task')).toBe(false);
    expect(isAiToolName('__proto__')).toBe(false);
  });

  it('classifies risk: reads run in the turn, writes are proposals; nothing destructive', () => {
    const risks = Object.fromEntries(
      Object.entries(AI_TOOL_REGISTRY).map(([name, def]) => [name, def.risk]),
    );
    expect(risks).toEqual({
      create_habit: 'write',
      create_task: 'write',
      get_goal_progress: 'read',
      list_today_tasks: 'read',
      log_habit_check_in: 'write',
      schedule_planner_block: 'write',
    });
    for (const name of AI_TOOL_NAMES) {
      expect(name).not.toMatch(/delete|remove|archive|export|password|account|session/);
    }
  });

  it('offers only the tools of the sources the user shares', () => {
    expect(offeredTools(all(false))).toEqual([]);
    expect(offeredTools(all(true)).map((t) => t.name)).toEqual([...AI_TOOL_NAMES]);
    expect(offeredTools(only('habits')).map((t) => t.name)).toEqual([
      'create_habit',
      'log_habit_check_in',
    ]);
    expect(offeredTools(only('tasksGoals')).map((t) => t.name)).toEqual([
      'create_task',
      'get_goal_progress',
      'list_today_tasks',
      'schedule_planner_block',
    ]);
    // Mood and journal never unlock a tool.
    expect(offeredTools(only('mood', 'journal', 'focus', 'insights'))).toEqual([]);
  });

  it('argument schemas are strict and become JSON Schema for the provider', () => {
    const task = AI_TOOL_REGISTRY.create_task.tool.args;
    expect(task.safeParse({ title: 'Read' }).success).toBe(true);
    expect(task.safeParse({ title: 'Read', userId: 'x' }).success).toBe(false);
    expect(task.safeParse({ title: '' }).success).toBe(false);
    expect(task.safeParse({ title: 'Read', dueDate: '2026-13-01' }).success).toBe(false);
    const log = AI_TOOL_REGISTRY.log_habit_check_in.tool.args;
    expect(log.safeParse({ habitId: 'not-a-uuid' }).success).toBe(false);
    const block = AI_TOOL_REGISTRY.schedule_planner_block.tool.args;
    expect(
      block.safeParse({
        date: '2026-12-05',
        start: '25:00',
        end: '26:00',
        kind: 'focus',
        title: 'x',
      }).success,
    ).toBe(false);
    expect(
      block.safeParse({
        date: '2026-12-05',
        start: '09:00',
        end: '10:00',
        kind: 'task',
        title: 'x',
      }).success,
    ).toBe(false);
    for (const def of Object.values(AI_TOOL_REGISTRY)) {
      const spec = toolSpec(def.tool);
      expect(spec.parameters).toMatchObject({ type: 'object', additionalProperties: false });
    }
  });

  it('writes bilingual previews with Persian digits in fa', () => {
    const task = AI_TOOL_REGISTRY.create_task;
    expect(
      task.preview({ title: 'Read 10 pages', dueDate: '2026-12-05', priority: 'high' }, {}),
    ).toEqual({
      en: 'Create task “Read 10 pages” (due 2026-12-05), priority high',
      fa: 'ساختن کار «Read 10 pages» (موعد ۲۰۲۶-۱۲-۰۵)، اولویت زیاد',
    });
    const habit = AI_TOOL_REGISTRY.create_habit;
    expect(habit.preview({ name: 'Walk', daysOfWeek: [1, 3] }, {}).en).toBe(
      'Create habit “Walk”, on Mon, Wed',
    );
    expect(habit.preview({ name: 'Walk' }, {}).fa).toBe('ساختن عادت «Walk»، هر روز');
    const block = AI_TOOL_REGISTRY.schedule_planner_block;
    expect(
      block.preview(
        { date: '2026-12-05', start: '09:00', end: '10:30', kind: 'focus', title: 'Deep work' },
        {},
      ).fa,
    ).toBe('برنامه‌ریزی بلوک تمرکز «Deep work» در ۲۰۲۶-۱۲-۰۵، ۰۹:۰۰ تا ۱۰:۳۰');
    const log = AI_TOOL_REGISTRY.log_habit_check_in;
    expect(log.preview({ habitId: 'x' }, { habitName: 'Run' })).toEqual({
      en: 'Mark habit “Run” done today',
      fa: 'ثبت انجام عادت «Run» برای امروز',
    });
    const long = task.preview({ title: 'x'.repeat(500) }, {});
    expect(Array.from(long.en)).toHaveLength(AI_TOOL_LIMITS.previewMaxLength);
    expect(faDigits('0123456789')).toBe('۰۱۲۳۴۵۶۷۸۹');
  });

  it('maps execution errors to codes without messages', () => {
    class HabitNotFoundError extends Error {
      override readonly name = 'HabitNotFoundError';
    }
    expect(errorCodeOf(new HabitNotFoundError('secret'))).toBe('not_found');
    expect(errorCodeOf(Object.assign(new Error('secret'), { code: 'VERSION_CONFLICT' }))).toBe(
      'version_conflict',
    );
    expect(errorCodeOf(Object.assign(new Error('x'), { code: 'has spaces!' }))).toBe(
      'execution_failed',
    );
    expect(errorCodeOf('boom')).toBe('execution_failed');
  });

  it('maps a stored row to the API shape', () => {
    const at = new Date('2026-12-03T10:00:00.000Z');
    const row = {
      id: '00000000-0000-7000-8000-000000000001',
      userId: 'u',
      conversationId: '00000000-0000-7000-8000-000000000002',
      messageId: '00000000-0000-7000-8000-000000000003',
      toolName: 'create_task',
      risk: 'write',
      input: { title: 'Read' },
      previewEn: 'Create task “Read”',
      previewFa: 'ساختن کار «Read»',
      status: 'executed',
      idempotencyKey: 'k',
      resultType: 'task',
      resultId: '00000000-0000-7000-8000-000000000004',
      errorCode: null,
      expiresAt: at,
      decidedAt: at,
      executedAt: at,
      createdAt: at,
      updatedAt: at,
    };
    const action = toToolAction(row);
    expect(action).toMatchObject({
      tool: 'create_task',
      status: 'executed',
      preview: { en: 'Create task “Read”', fa: 'ساختن کار «Read»' },
      result: { type: 'task', id: row.resultId },
      executedAt: at.toISOString(),
    });
    expect('data' in action).toBe(false);
    expect(aiToolActionSchema.safeParse(action).success).toBe(true);
    expect(toToolAction({ ...row, resultType: null, resultId: null }, { tasks: [] })).toMatchObject(
      { result: null, data: { tasks: [] } },
    );
  });

  it('keeps the response schemas equal to the shared types', () => {
    expectTypeOf<z.output<typeof aiToolActionSchema>>().toEqualTypeOf<AiToolAction>();
    expectTypeOf<z.output<typeof aiToolActionListSchema>>().toEqualTypeOf<AiToolActionList>();
  });
});
