import { CalendarDays, Lock } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import type { CSSProperties, ReactNode } from 'react';
import {
  HEAT_WEEKS,
  SAMPLE_CONSISTENCY,
  SAMPLE_STATUSES,
  SAMPLE_WEEK,
  bilingualWeek,
  sampleHeatGrid,
  sampleScheduleChange,
  weekStartFor,
  weekdayNames,
  type SampleStatus,
} from './sample-data';

/**
 * HTML/CSS mockups of the product for the landing page (ADR-0033) — real markup, not images, so
 * they translate, mirror in RTL, scale crisply and stay readable by assistive technology. All
 * figures are deterministic sample data and each mockup says so.
 */

function SampleBadge() {
  const t = useTranslations('home');
  return <span className="lp-badge">{t('sampleData')}</span>;
}

function MockFrame({
  title,
  children,
  className = '',
  icon,
}: {
  title: string;
  children: ReactNode;
  className?: string;
  icon?: ReactNode;
}) {
  return (
    <figure className={`lp-mock ${className}`} data-tilt="">
      <span className="lp-mock__shine" aria-hidden="true" />
      <figcaption className="lp-mock__bar">
        <span className="lp-mock__title">
          {icon}
          {title}
        </span>
        <SampleBadge />
      </figcaption>
      {children}
    </figure>
  );
}

function StatusMark({ status }: { status: SampleStatus }) {
  return <span className="lp-status" data-status={status} aria-hidden="true" />;
}

export function RecordMock() {
  const t = useTranslations('home.record');
  const locale = useLocale();
  const format = useFormatter();
  const days = weekdayNames(locale, weekStartFor(locale));
  return (
    <MockFrame title={t('mockTitle')} className="lp-mock--record">
      <table className="lp-week">
        <thead>
          <tr>
            <td />
            {days.map((day, i) => (
              <th key={i} scope="col" data-today={i === 6 ? 'true' : undefined}>
                {day}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {SAMPLE_WEEK.map((habit, row) => (
            <tr key={habit.key} data-reveal="" style={{ '--reveal-i': row } as CSSProperties}>
              <th scope="row">
                <span className="lp-week__name">{t(`habits.${habit.key}`)}</span>
                {habit.progress ? (
                  <span className="lp-week__progress">
                    <span
                      className="lp-week__bar"
                      style={
                        {
                          '--lp-fill': `${Math.round((habit.progress.done / habit.progress.target) * 100)}%`,
                        } as CSSProperties
                      }
                    />
                    {t('progress', {
                      done: format.number(habit.progress.done),
                      target: format.number(habit.progress.target),
                    })}
                  </span>
                ) : null}
              </th>
              {habit.days.map((status, i) => (
                <td key={i} data-today={i === 6 ? 'true' : undefined}>
                  <StatusMark status={status} />
                  <span className="lp-sr">{t(`statuses.${status}`)}</span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="lp-legend" aria-label={t('statusLegend')}>
        {SAMPLE_STATUSES.map((status) => (
          <li key={status}>
            <StatusMark status={status} />
            {t(`statuses.${status}`)}
          </li>
        ))}
      </ul>
    </MockFrame>
  );
}

const RING_RADIUS = 52;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

export function ConsistencyMock() {
  const t = useTranslations('home.consistency');
  const format = useFormatter();
  const locale = useLocale();
  const grid = sampleHeatGrid();
  const { rate, currentStreak, longestStreak } = SAMPLE_CONSISTENCY;
  const percent = Math.round(rate * 100);
  const streak = (count: number) =>
    t.rich('days', {
      count,
      em: (chunks) => (
        <span className="lp-stat__value" data-count-to={count}>
          {chunks}
        </span>
      ),
    });
  return (
    <MockFrame title={t('kicker')} className="lp-mock--consistency">
      <div className="lp-consistency" data-reveal="">
        <div className="lp-ring" role="img" aria-label={t('ringLabel', { value: rate })}>
          <svg viewBox="0 0 128 128" aria-hidden="true">
            <circle className="lp-ring__track" cx="64" cy="64" r={RING_RADIUS} />
            <circle
              className="lp-ring__value"
              cx="64"
              cy="64"
              r={RING_RADIUS}
              style={
                {
                  '--lp-ring-length': RING_LENGTH.toFixed(2),
                  '--lp-ring-offset': (RING_LENGTH * (1 - rate)).toFixed(2),
                } as CSSProperties
              }
            />
          </svg>
          <span className="lp-ring__label" aria-hidden="true">
            <span className="lp-ring__number">
              <span data-count-to={percent}>{format.number(percent)}</span>
              <span className="lp-ring__unit">{locale === 'fa' ? '٪' : '%'}</span>
            </span>
            <span className="lp-ring__caption">{t('ringCaption')}</span>
          </span>
        </div>
        <dl className="lp-stats">
          <div className="lp-stat">
            <dt>{t('current')}</dt>
            <dd>{streak(currentStreak)}</dd>
          </div>
          <div className="lp-stat">
            <dt>{t('longest')}</dt>
            <dd>{streak(longestStreak)}</dd>
          </div>
        </dl>
      </div>
      <div className="lp-heat" data-reveal="">
        <div
          className="lp-heat__grid"
          role="img"
          aria-label={t('heatLabel')}
          style={{ '--lp-weeks': HEAT_WEEKS } as CSSProperties}
        >
          {grid.map((week, w) =>
            week.map((level, d) => (
              <span
                key={`${w}-${d}`}
                className="lp-heat__cell"
                data-level={level}
                style={{ '--i': w * 7 + d } as CSSProperties}
              />
            )),
          )}
        </div>
        <div className="lp-heat__legend" aria-hidden="true">
          <span>{t('less')}</span>
          {[0, 1, 2, 3, 4].map((level) => (
            <span key={level} className="lp-heat__cell" data-level={level} />
          ))}
          <span>{t('more')}</span>
        </div>
      </div>
    </MockFrame>
  );
}

export function ScheduleMock() {
  const t = useTranslations('home.schedule');
  const locale = useLocale();
  const weekStart = weekStartFor(locale);
  const days = weekdayNames(locale, weekStart);
  const { effective, lastBefore, weeks } = sampleScheduleChange(weekStart);
  return (
    <MockFrame
      title={t('kicker')}
      className="lp-mock--schedule"
      icon={<CalendarDays aria-hidden="true" className="lp-mock__icon" />}
    >
      <div className="lp-schedule">
        <div className="lp-schedule__head" aria-hidden="true">
          <span />
          {days.map((day, i) => (
            <span key={i}>{day}</span>
          ))}
        </div>
        <div className="lp-schedule__group" data-phase="before" data-reveal="">
          <p className="lp-schedule__label">
            <strong>{t('before')}</strong>
            <span>{t('until', { date: lastBefore })}</span>
          </p>
          {weeks
            .filter((w) => w.before)
            .map((week, w) => (
              <div className="lp-schedule__row" key={w}>
                <span />
                {week.days.map((day, i) => (
                  <span key={i} className="lp-schedule__cell" data-scheduled={day.scheduled}>
                    <span className="lp-status" data-status={day.status} aria-hidden="true" />
                  </span>
                ))}
              </div>
            ))}
          <p className="lp-schedule__kept">
            <Lock aria-hidden="true" className="lp-mock__icon" />
            {t('kept')}
          </p>
        </div>
        <div className="lp-schedule__divider" aria-hidden="true" />
        <div className="lp-schedule__group" data-phase="after" data-reveal="">
          <p className="lp-schedule__label">
            <strong>{t('after')}</strong>
            <span>{t('from', { date: effective })}</span>
          </p>
          {weeks
            .filter((w) => !w.before)
            .map((week, w) => (
              <div className="lp-schedule__row" key={w}>
                <span />
                {week.days.map((day, i) => (
                  <span key={i} className="lp-schedule__cell" data-scheduled={day.scheduled}>
                    <span className="lp-status" data-status={day.status} aria-hidden="true" />
                  </span>
                ))}
              </div>
            ))}
        </div>
      </div>
    </MockFrame>
  );
}

function CalendarCard({ locale, label }: { locale: 'en' | 'fa'; label: string }) {
  const week = bilingualWeek();
  const intlLocale = locale === 'fa' ? 'fa-IR-u-ca-persian' : 'en-US';
  const month = new Intl.DateTimeFormat(intlLocale, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(week[0]);
  const weekday = new Intl.DateTimeFormat(intlLocale, { weekday: 'short', timeZone: 'UTC' });
  const day = new Intl.DateTimeFormat(intlLocale, { day: 'numeric', timeZone: 'UTC' });
  return (
    <div
      className="lp-cal"
      dir={locale === 'fa' ? 'rtl' : 'ltr'}
      data-calendar={locale === 'fa' ? 'solar-hijri' : 'gregorian'}
    >
      <p className="lp-cal__label">{label}</p>
      <p className="lp-cal__month" lang={locale}>
        {month}
      </p>
      <ol className="lp-cal__week" lang={locale}>
        {week.map((date, i) => (
          <li key={i} data-highlight={i === 0 ? 'true' : undefined}>
            <span className="lp-cal__weekday">{weekday.format(date)}</span>
            <span className="lp-cal__day">{day.format(date)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function BilingualMock() {
  const t = useTranslations('home.bilingual');
  return (
    <MockFrame title={t('sameWeek')} className="lp-mock--bilingual">
      <div className="lp-cals" data-reveal="">
        <CalendarCard locale="fa" label={t('solarHijri')} />
        <CalendarCard locale="en" label={t('gregorian')} />
      </div>
    </MockFrame>
  );
}
