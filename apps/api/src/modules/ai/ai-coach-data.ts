import { Injectable } from '@nestjs/common';
import { addDays, localDateAt } from '@habit/habit-engine';
import { AI_COACH_LIMITS, type AiContextSources } from '@habit/shared-types';
import { PrismaService } from '../../database/index.js';
import { fromDbDate, toDbDate } from '../habits/index.js';
import {
  JOURNAL_ENTRY_MAX,
  SECTION_ITEM_MAX,
  type CoachContextData,
  type CoachHabitItem,
  type CoachMoodDay,
} from './ai-coach-context.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HABITS_MAX = 50;
const CHECK_INS_MAX = 5000;

export interface CoachWindow {
  readonly from: string;
  readonly to: string;
  readonly timeZone: string;
}

/**
 * Loads the coach's context data (backlog P7-03, ADR-0063 §4) for **one user** and **only the
 * enabled sources**: every query is filtered by `userId`, bounded by the window and a row cap, and
 * selects only the columns the context uses (names, titles, statuses, dates, counts — never notes
 * of habits, focus sessions or mood check-ins). Journal entries are read only when the user turned
 * the journal source on.
 */
@Injectable()
export class AiCoachDataLoader {
  constructor(private readonly prisma: PrismaService) {}

  /** The context window: the user's last 14 local days, today included. */
  async window(userId: string, now: Date): Promise<CoachWindow> {
    const prefs = await this.prisma.userPreference.findUnique({
      where: { userId },
      select: { timezone: true },
    });
    const timeZone = prefs?.timezone ?? 'UTC';
    const to = localDateAt(now, timeZone);
    return { from: addDays(to, -(AI_COACH_LIMITS.contextDays - 1)), to, timeZone };
  }

  async load(
    userId: string,
    sources: AiContextSources,
    window: CoachWindow,
    now: Date,
  ): Promise<CoachContextData> {
    const since = new Date(now.getTime() - AI_COACH_LIMITS.contextDays * DAY_MS);
    const range = { gte: toDbDate(window.from), lte: toDbDate(window.to) };
    const [habits, tasksGoals, focus, insights, mood, journal] = await Promise.all([
      sources.habits ? this.habits(userId, range) : undefined,
      sources.tasksGoals ? this.tasksGoals(userId, since) : undefined,
      sources.focus ? this.focus(userId, since, window.timeZone) : undefined,
      sources.insights ? this.insights(userId) : undefined,
      sources.mood ? this.mood(userId, range) : undefined,
      sources.journal ? this.journal(userId, range) : undefined,
    ]);
    return {
      ...(habits ? { habits } : {}),
      ...(tasksGoals ?? {}),
      ...(focus ? { focus } : {}),
      ...(insights ? { insights } : {}),
      ...(mood ? { mood } : {}),
      ...(journal ? { journal } : {}),
    };
  }

  private async habits(userId: string, range: { gte: Date; lte: Date }): Promise<CoachHabitItem[]> {
    const [habits, checkIns] = await Promise.all([
      this.prisma.habit.findMany({
        where: { userId, archivedAt: null, deletedAt: null },
        select: { id: true, name: true, type: true },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        take: HABITS_MAX,
      }),
      this.prisma.habitCheckIn.findMany({
        where: { userId, localDate: range },
        select: { habitId: true, localDate: true, action: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: CHECK_INS_MAX,
      }),
    ]);
    // The latest operation per habit and day is the day's state.
    const latest = new Map<string, string>();
    for (const c of checkIns) latest.set(`${c.habitId}|${fromDbDate(c.localDate)}`, c.action);
    const counts = new Map<string, { done: number; skipped: number }>();
    for (const [key, action] of latest) {
      const habitId = key.slice(0, key.indexOf('|'));
      const entry = counts.get(habitId) ?? { done: 0, skipped: 0 };
      if (action === 'set') entry.done += 1;
      if (action === 'skip') entry.skipped += 1;
      counts.set(habitId, entry);
    }
    return habits.map((h) => ({
      name: h.name,
      type: h.type,
      doneDays: counts.get(h.id)?.done ?? 0,
      skippedDays: counts.get(h.id)?.skipped ?? 0,
    }));
  }

  private async tasksGoals(userId: string, since: Date): Promise<CoachContextData> {
    const [goals, tasks, tasksCompleted] = await Promise.all([
      this.prisma.goal.findMany({
        where: {
          userId,
          deletedAt: null,
          archivedAt: null,
          status: { in: ['not_started', 'in_progress'] },
        },
        select: { title: true, status: true, targetDate: true },
        orderBy: [{ targetDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
        take: SECTION_ITEM_MAX / 2,
      }),
      this.prisma.task.findMany({
        where: {
          userId,
          deletedAt: null,
          archivedAt: null,
          status: { in: ['todo', 'in_progress'] },
        },
        select: { title: true, status: true, priority: true, dueDate: true },
        orderBy: [{ dueDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
        take: SECTION_ITEM_MAX,
      }),
      this.prisma.task.count({
        where: { userId, deletedAt: null, status: 'completed', completedAt: { gte: since } },
      }),
    ]);
    return {
      goals: goals.map((g) => ({
        title: g.title,
        status: g.status,
        targetDate: g.targetDate ? fromDbDate(g.targetDate) : null,
      })),
      tasks: tasks.map((t) => ({
        title: t.title,
        status: t.status,
        priority: t.priority,
        dueDate: t.dueDate ? fromDbDate(t.dueDate) : null,
      })),
      tasksCompleted,
    };
  }

  private async focus(userId: string, since: Date, timeZone: string) {
    const sessions = await this.prisma.focusSession.findMany({
      where: { userId, startedAt: { gte: since }, status: { in: ['completed', 'abandoned'] } },
      select: { status: true, startedAt: true, actualSeconds: true },
      take: CHECK_INS_MAX,
    });
    const completed = sessions.filter((s) => s.status === 'completed');
    const seconds = completed.reduce((n, s) => n + (s.actualSeconds ?? 0), 0);
    return {
      completedSessions: completed.length,
      focusMinutes: Math.round(seconds / 60),
      abandonedSessions: sessions.length - completed.length,
      activeDays: new Set(completed.map((s) => localDateAt(s.startedAt, timeZone))).size,
    };
  }

  private async insights(userId: string) {
    const rows = await this.prisma.recommendation.findMany({
      where: { userId, status: { in: ['detected', 'presented', 'accepted', 'experimenting'] } },
      select: { type: true, subjectKind: true, status: true },
      orderBy: [{ detectedAt: 'desc' }, { id: 'desc' }],
      take: SECTION_ITEM_MAX,
    });
    return rows;
  }

  private async mood(userId: string, range: { gte: Date; lte: Date }): Promise<CoachMoodDay[]> {
    const rows = await this.prisma.moodRecord.findMany({
      where: { userId, localDate: range },
      select: { localDate: true, mood: true, energy: true, stress: true },
      take: CHECK_INS_MAX,
    });
    const days = new Map<string, { mood: number[]; energy: number[]; stress: number[] }>();
    for (const r of rows) {
      const date = fromDbDate(r.localDate);
      const day = days.get(date) ?? { mood: [], energy: [], stress: [] };
      if (r.mood !== null) day.mood.push(r.mood);
      if (r.energy !== null) day.energy.push(r.energy);
      if (r.stress !== null) day.stress.push(r.stress);
      days.set(date, day);
    }
    const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
    return [...days].map(([date, d]) => ({
      date,
      mood: mean(d.mood),
      energy: mean(d.energy),
      stress: mean(d.stress),
    }));
  }

  private async journal(userId: string, range: { gte: Date; lte: Date }) {
    const rows = await this.prisma.journalEntry.findMany({
      where: { userId, entryDate: range },
      select: { entryDate: true, title: true, body: true },
      orderBy: [{ entryDate: 'desc' }, { id: 'desc' }],
      take: JOURNAL_ENTRY_MAX,
    });
    return rows.map((r) => ({ date: fromDbDate(r.entryDate), title: r.title, body: r.body }));
  }
}
