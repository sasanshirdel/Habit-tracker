'use client';

import { getIntlLocale, type CalendarSystem } from '@habit/localization';
import {
  GENERATED_REVIEW_KINDS,
  type GeneratedReview,
  type GeneratedReviewAction,
  type GeneratedReviewGoalStatus,
  type GeneratedReviewKind,
  type GeneratedReviewSubjectName,
} from '@habit/shared-types';
import { Button, Skeleton } from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { createElement, useState, type ReactNode } from 'react';
import { QueryError } from '@/components/status/query-error';
import type { Locale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';
import { useGeneratedReviews } from '@/lib/reviews/generated';
import { periodLabel } from './period';

type Kind = 'habit' | 'goal' | 'task';
const HREF: Record<Kind, (id: string) => string> = {
  habit: (id) => `/habits/${id}`,
  goal: (id) => `/goals/${id}`,
  task: () => '/tasks',
};

const LINK_CLASS =
  'inline-flex min-h-11 min-w-11 items-center font-medium text-accent underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-accent/50';

/** A locale-aware link (`createElement`: the navigation `Link` is not a static component here). */
function appLink(href: string, label: string, kind: string): ReactNode {
  return createElement(
    Link,
    { href, className: LINK_CLASS, 'data-generated-link': kind } as never,
    label,
  );
}

/** ISO weekday (1 = Monday) as a long weekday name; 2024-01-01 was a Monday. */
function weekdayName(weekday: number, locale: Locale): string {
  return new Intl.DateTimeFormat(getIntlLocale(locale), {
    weekday: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(2024, 0, weekday, 12)));
}

/**
 * Generated weekly and monthly reviews (backlog P6-06, ADR-0060) on the reviews page, beside the
 * guided review of P4-09: the latest closed week or month (or an earlier one picked from the
 * list), with its five sections — achievements, consistency, challenges, goal progress, next
 * actions — each with an evidence table. Every number comes from the server's rules; nothing is
 * computed or worded by a model. Names are the current ones; a deleted item reads "Deleted …".
 */
export function GeneratedReviews({ calendar }: { calendar: CalendarSystem }) {
  const t = useTranslations('reviews.generated');
  const tReviews = useTranslations('reviews');
  const locale = useLocale() as Locale;
  const [kind, setKind] = useState<GeneratedReviewKind>('weekly');
  const [picked, setPicked] = useState<string | null>(null);
  const query = useGeneratedReviews(kind);
  const items = query.data?.items ?? [];
  const review = items.find((r) => r.id === picked) ?? items[0] ?? null;
  const label = (r: Pick<GeneratedReview, 'periodStart' | 'periodEnd'>) =>
    periodLabel(r, locale, calendar, (from, to) => tReviews('range', { from, to }));

  return (
    <section
      className="flex flex-col gap-4"
      aria-labelledby="generated-reviews"
      data-generated-reviews=""
      data-generated-kind={kind}
    >
      <div className="flex flex-col gap-1">
        <h2 id="generated-reviews" className="text-lg font-semibold text-text-primary">
          {t('title')}
        </h2>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="group"
          aria-label={t('kinds.label')}
          className="inline-flex rounded-lg border border-border p-1"
        >
          {GENERATED_REVIEW_KINDS.map((k) => (
            <Button
              key={k}
              type="button"
              size="sm"
              variant={k === kind ? 'secondary' : 'ghost'}
              aria-pressed={k === kind}
              className="min-h-11"
              data-generated-kind-button={k}
              onClick={() => {
                setKind(k);
                setPicked(null);
              }}
            >
              {t(`kinds.${k}`)}
            </Button>
          ))}
        </div>
        {items.length > 1 && review && (
          <label className="flex items-center gap-2 text-sm text-text-secondary">
            {t('period')}
            <select
              className="min-h-11 rounded-md border border-border bg-surface px-2 text-text-primary"
              value={review.id}
              data-generated-period-select=""
              onChange={(e) => setPicked(e.target.value)}
            >
              {items.map((r) => (
                <option key={r.id} value={r.id}>
                  {label(r)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {query.isError ? (
        <QueryError error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      ) : !review ? (
        <p className="text-text-secondary" data-generated-none="">
          {t(`none.${kind}`)}
        </p>
      ) : (
        <ReviewBody key={review.id} review={review} periodText={label(review)} />
      )}
    </section>
  );
}

function ReviewBody({ review, periodText }: { review: GeneratedReview; periodText: string }) {
  const t = useTranslations('reviews.generated');
  const locale = useLocale() as Locale;
  const p = review.payload;
  const names = {
    habit: new Map(review.names.habits.map((n) => [n.id, n] as const)),
    goal: new Map(review.names.goals.map((n) => [n.id, n] as const)),
    task: new Map(review.names.tasks.map((n) => [n.id, n] as const)),
  };
  const nameOf = (kind: Kind, id: string): GeneratedReviewSubjectName =>
    names[kind].get(id) ?? { id, name: null };
  const text = (kind: Kind, id: string) => nameOf(kind, id).name ?? t(`deleted.${kind}`);
  const link = (kind: Kind, id: string): ReactNode => {
    const n = nameOf(kind, id);
    if (n.name === null) return <span className="text-text-secondary">{t(`deleted.${kind}`)}</span>;
    return appLink(HREF[kind](id), n.name, kind);
  };
  const minutes = Math.round(p.achievements.focusSeconds / 60);
  const goalStatus = (s: GeneratedReviewGoalStatus) => t(`goals.status.${s}`);

  const achievements: ReactNode[] = [
    ...p.achievements.habits.map((h) => (
      <>
        {link('habit', h.habitId)}{' '}
        {t('achievements.habit', {
          ratio: h.rate,
          completed: h.completed,
          judged: h.completed + h.missed,
        })}
      </>
    )),
    ...p.achievements.streaks.map((s) => (
      <>
        {link('habit', s.habitId)}{' '}
        {t(s.unit === 'day' ? 'achievements.streakDays' : 'achievements.streakPeriods', {
          count: s.length,
        })}
      </>
    )),
    ...p.achievements.goalsCompleted.map((g) => (
      <>
        {link('goal', g.goalId)} {t('achievements.goalCompleted')}
      </>
    )),
    ...p.achievements.milestones.map((m) => (
      <>
        {link('goal', m.goalId)} {t('achievements.milestones', { count: m.count })}
      </>
    )),
    ...(p.achievements.tasksCompleted > 0
      ? [<>{t('achievements.tasks', { count: p.achievements.tasksCompleted })}</>]
      : []),
    ...(p.achievements.focusSeconds > 0
      ? [<>{t('achievements.focus', { minutes, sessions: p.achievements.focusSessions })}</>]
      : []),
  ];

  const c = p.consistency;
  const consistency: ReactNode[] =
    c.completionRate === null
      ? [<>{t('consistency.noRate')}</>]
      : [
          <>{t('consistency.rate', { ratio: c.completionRate })}</>,
          ...(c.consistency === null
            ? []
            : [<>{t('consistency.mean', { ratio: c.consistency })}</>]),
          ...(c.change === null
            ? []
            : [
                <>
                  {t(
                    c.change > 0
                      ? 'consistency.up'
                      : c.change < 0
                        ? 'consistency.down'
                        : 'consistency.same',
                    { points: Math.round(Math.abs(c.change) * 100) },
                  )}
                </>,
              ]),
        ];

  const ch = p.challenges;
  const challenges: ReactNode[] = [
    ...ch.habits.map((h) => (
      <>
        {link('habit', h.habitId)}{' '}
        {t('challenges.habit', {
          ratio: h.rate,
          completed: h.completed,
          judged: h.completed + h.missed,
        })}
      </>
    )),
    ...(ch.overdueTasks > 0 ? [<>{t('challenges.overdue', { count: ch.overdueTasks })}</>] : []),
    ...ch.offTrackGoals.map((g) => (
      <>
        {link('goal', g.goalId)} {t('challenges.goal', { ratio: g.progress ?? 0 })}
      </>
    )),
    ...(ch.weakWeekday
      ? [
          <>
            {t('challenges.weekday', {
              weekday: weekdayName(ch.weakWeekday.weekday, locale),
              ratio: ch.weakWeekday.rate,
              otherRatio: ch.weakWeekday.otherRate,
            })}
          </>,
        ]
      : []),
  ];

  const goals: ReactNode[] = p.goals.map((g) => (
    <>
      {link('goal', g.goalId)}{' '}
      {g.progress === null
        ? t('goals.noProgress', { status: goalStatus(g.status) })
        : t('goals.progress', { ratio: g.progress, status: goalStatus(g.status) })}
    </>
  ));

  const action = (a: GeneratedReviewAction): ReactNode => (
    <>
      {t(`next.${a.type}`, {
        weekday: a.weekday === null ? '' : weekdayName(a.weekday, locale),
      })}{' '}
      {a.habitId
        ? link('habit', a.habitId)
        : a.goalId
          ? link('goal', a.goalId)
          : a.type === 'review_habits'
            ? appLink('/habits', t('next.openHabits'), 'habits')
            : appLink('/tasks', t('next.openTasks'), 'task')}{' '}
      <span className="text-xs text-text-secondary">
        {a.source === 'insight' ? t('next.fromInsight') : t('next.fromRule')}
      </span>
    </>
  );

  const percent = (v: number | null) =>
    v === null ? t('evidence.none') : t('evidence.percent', { ratio: v });
  const num = (v: number) => t('evidence.number', { value: v });

  return (
    <article
      className="flex flex-col gap-4 rounded-xl border border-border p-4"
      aria-label={t('articleLabel', { kind: t(`kinds.${review.kind}`), period: periodText })}
      data-generated-review={review.kind}
      data-generated-status={review.status}
      data-generated-period={review.periodStart}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium text-text-primary">{periodText}</p>
        <p className="text-xs text-text-secondary">{t('rules')}</p>
      </div>
      {p.empty && (
        <p className="text-text-secondary" data-generated-empty="">
          {t('emptyPeriod')}
        </p>
      )}

      <Section
        id="achievements"
        title={t('sections.achievements')}
        none={t('achievements.none')}
        lines={achievements}
      >
        <Evidence
          rows={[
            [t('evidence.habitsHigh'), num(p.achievements.habits.length)],
            [t('evidence.goalsCompleted'), num(p.achievements.goalsCompleted.length)],
            [
              t('evidence.milestones'),
              num(p.achievements.milestones.reduce((s, m) => s + m.count, 0)),
            ],
            [t('evidence.tasksCompleted'), num(p.achievements.tasksCompleted)],
            [t('evidence.focusMinutes'), num(minutes)],
            [t('evidence.focusSessions'), num(p.achievements.focusSessions)],
            [t('evidence.streaks'), num(p.achievements.streaks.length)],
          ]}
        />
      </Section>

      <Section id="consistency" title={t('sections.consistency')} none={null} lines={consistency}>
        <Evidence
          rows={[
            [t('evidence.completed'), num(c.completed)],
            [t('evidence.missed'), num(c.missed)],
            [t('evidence.skipped'), num(c.skipped)],
            [t('evidence.completionRate'), percent(c.completionRate)],
            [t('evidence.previousRate'), percent(c.previousCompletionRate)],
            [t('evidence.consistency'), percent(c.consistency)],
            [t('evidence.previousConsistency'), percent(c.previousConsistency)],
          ]}
          weekdays={c.weekdays.map((w) => ({
            name: weekdayName(w.weekday, locale),
            completed: num(w.completed),
            missed: num(w.missed),
            rate: percent(w.rate),
          }))}
        />
      </Section>

      <Section
        id="challenges"
        title={t('sections.challenges')}
        none={t('challenges.none')}
        lines={challenges}
      >
        <Evidence
          rows={[
            [t('evidence.habitsLow'), num(ch.habits.length)],
            [t('evidence.overdue'), num(ch.overdueTasks)],
            [t('evidence.goalsOff'), num(ch.offTrackGoals.length)],
            [
              t('evidence.weekdayGap'),
              ch.weakWeekday ? percent(ch.weakWeekday.gap) : t('evidence.none'),
            ],
          ]}
        />
      </Section>

      <Section id="goals" title={t('sections.goals')} none={t('goals.none')} lines={goals}>
        <Evidence
          rows={p.goals.map((g) => [
            text('goal', g.goalId),
            `${percent(g.progress)} · ${goalStatus(g.status)}`,
          ])}
        />
      </Section>

      <Section
        id="next"
        title={t('sections.next')}
        none={t('next.none')}
        lines={p.nextActions.map(action)}
        ordered
      >
        <Evidence
          rows={p.nextActions.map((a, i) => [
            num(i + 1),
            a.source === 'insight' ? t('next.fromInsight') : t('next.fromRule'),
          ])}
        />
      </Section>
    </article>
  );
}

function Section({
  id,
  title,
  none,
  lines,
  ordered = false,
  children,
}: {
  id: string;
  title: string;
  none: string | null;
  lines: ReactNode[];
  ordered?: boolean;
  children: ReactNode;
}) {
  const locale = useLocale() as Locale;
  const listClass = 'flex flex-col gap-1 ps-5 text-sm text-text-primary';
  // Persian list numbers in fa (the marker is not part of the text, so it needs its own style).
  const marker = !ordered
    ? 'list-disc'
    : locale === 'fa'
      ? '[list-style-type:persian]'
      : 'list-decimal';
  return (
    <section
      className="flex flex-col gap-2 border-t border-border pt-3"
      aria-labelledby={`generated-${id}`}
      data-generated-section={id}
    >
      <h3 id={`generated-${id}`} className="font-semibold text-text-primary">
        {title}
      </h3>
      {lines.length === 0
        ? none && <p className="text-sm text-text-secondary">{none}</p>
        : createElement(
            ordered ? 'ol' : 'ul',
            {
              className: `${listClass} ${marker}`,
              'data-generated-list': ordered ? 'ordered' : 'plain',
            },
            lines.map((line, i) => (
              <li key={i} dir="auto">
                {line}
              </li>
            )),
          )}
      {children}
    </section>
  );
}

function Evidence({
  rows,
  weekdays,
}: {
  rows: [string, string][];
  weekdays?: { name: string; completed: string; missed: string; rate: string }[];
}) {
  const t = useTranslations('reviews.generated.evidence');
  if (rows.length === 0 && !weekdays) return null;
  const cell = 'py-1 pe-3 text-start';
  return (
    <details className="text-sm" data-generated-evidence="">
      <summary className="flex min-h-11 cursor-pointer items-center text-sm text-text-secondary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50">
        {t('title')}
      </summary>
      <div className="mt-2 flex flex-col gap-3 overflow-x-auto">
        {rows.length > 0 && (
          <table className="w-full text-start text-sm">
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className={`${cell} font-medium`}>
                  {t('item')}
                </th>
                <th scope="col" className={`${cell} font-medium`}>
                  {t('value')}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([k, v], i) => (
                <tr key={i} className="border-b border-border">
                  <th scope="row" className={`${cell} font-normal text-text-secondary`}>
                    {k}
                  </th>
                  <td className={`${cell} tabular-nums`}>{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {weekdays && (
          <table className="w-full text-start text-sm" data-generated-weekdays="">
            <caption className="mb-1 text-start text-xs text-text-secondary">
              {t('weekdays')}
            </caption>
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className={`${cell} font-medium`}>
                  {t('weekday')}
                </th>
                <th scope="col" className={`${cell} font-medium`}>
                  {t('completed')}
                </th>
                <th scope="col" className={`${cell} font-medium`}>
                  {t('missed')}
                </th>
                <th scope="col" className={`${cell} font-medium`}>
                  {t('rate')}
                </th>
              </tr>
            </thead>
            <tbody>
              {weekdays.map((w) => (
                <tr key={w.name} className="border-b border-border">
                  <th scope="row" className={`${cell} font-normal`}>
                    {w.name}
                  </th>
                  <td className={`${cell} tabular-nums`}>{w.completed}</td>
                  <td className={`${cell} tabular-nums`}>{w.missed}</td>
                  <td className={`${cell} tabular-nums`}>{w.rate}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </details>
  );
}
