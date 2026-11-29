import type { GoalProgressPoint } from '@habit/shared-types';
import { GOAL_PROGRESS_LIMITS } from '@habit/shared-validation';
import { normalizeDigits } from '@/lib/habits/format';

/**
 * Pure helpers of the goal progress UI (backlog P4-02, ADR-0041). The numbers themselves come
 * from the API (deterministic backend code); these only parse input and lay out the chart.
 */

/**
 * A typed progress amount: Persian / Arabic-Indic digits accepted, a leading minus (`-` or `−`)
 * records a setback. `null` unless it is a non-zero number of at most three decimals within the
 * API's range.
 */
export function parseProgressAmount(input: string): number | null {
  const text = normalizeDigits(input).replace(/^[−‐-]/, '-');
  if (!/^-?\d+(\.\d{1,3})?$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value === 0) return null;
  if (Math.abs(value) > GOAL_PROGRESS_LIMITS.amountMax) return null;
  return value;
}

/** A typed milestone amount (0 or more, at most three decimals); `null` when malformed. */
export function parseMilestoneAmount(input: string): number | null {
  const text = normalizeDigits(input);
  if (!/^\d+(\.\d{1,3})?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) && value <= GOAL_PROGRESS_LIMITS.amountMax ? value : null;
}

/** `ids` with the item at `index` moved one place up (`-1`) or down (`+1`); unchanged at the ends. */
export function moved(ids: readonly string[], index: number, delta: -1 | 1): string[] {
  const target = index + delta;
  if (index < 0 || index >= ids.length || target < 0 || target >= ids.length) return [...ids];
  const next = [...ids];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export interface ChartPoint {
  date: string;
  total: number;
  x: number;
  y: number;
}

export interface ChartLayout {
  points: ChartPoint[];
  /** y of the target line, or `null` without one. */
  targetY: number | null;
  /** y of zero (the baseline). */
  zeroY: number;
}

/**
 * Lays the cumulative series out on a `width × height` plot (inside `pad`): x by date order (the
 * caller mirrors it in RTL), y from min(0, totals) to max(target, totals) so the target and the
 * baseline are always visible. One point sits in the middle.
 */
export function chartLayout(
  series: readonly GoalProgressPoint[],
  target: number | null,
  width: number,
  height: number,
  pad: number,
): ChartLayout {
  const totals = series.map((p) => p.total);
  const high = Math.max(0, target ?? 0, ...totals);
  const low = Math.min(0, ...totals);
  const span = high - low || 1;
  const plotW = width - pad * 2;
  const plotH = height - pad * 2;
  const yOf = (v: number) => pad + plotH * (1 - (v - low) / span);
  const points = series.map((p, i) => ({
    date: p.date,
    total: p.total,
    x: series.length === 1 ? pad + plotW / 2 : pad + (plotW * i) / (series.length - 1),
    y: yOf(p.total),
  }));
  return { points, targetY: target === null ? null : yOf(target), zeroY: yOf(0) };
}
