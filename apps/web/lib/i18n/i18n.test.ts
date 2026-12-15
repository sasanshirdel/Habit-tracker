import { ANALYTICS_METRIC_IDS } from '@habit/shared-types';
import { createFormatter, createTranslator, type IntlError } from 'next-intl';
import { describe, expect, it } from 'vitest';
import {
  defaultLocale,
  getDirection,
  getIntlLocale,
  isLocale,
  locales,
  parseLocale,
  type Locale,
} from './config';
import { DEFAULT_TIME_ZONE, formats } from './formats';
import { messages } from './messages';
import { routing } from './routing';

type Catalogue = Record<string, unknown>;

/** `{ a: { b: 'x' } }` → `[['a.b', 'x']]`. */
function entries(obj: Catalogue, prefix = ''): Array<[string, unknown]> {
  return Object.entries(obj).flatMap(([k, v]) =>
    v && typeof v === 'object'
      ? entries(v as Catalogue, `${prefix}${k}.`)
      : [[`${prefix}${k}`, v] as [string, unknown]],
  );
}

/** ICU argument names used by a message (`{count, plural, …}`, `{date, date, long}`, `{name}`). */
function icuArguments(message: string): string[] {
  return [
    ...new Set([...message.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g)].map((m) => m[1] ?? '')),
  ].sort();
}

const throwOnError = (error: IntlError) => {
  throw error;
};

function translator(locale: Locale) {
  // Keys are checked dynamically here, so the typed signature is widened on purpose.
  return createTranslator({
    locale,
    messages: messages[locale],
    formats,
    timeZone: DEFAULT_TIME_ZONE,
    onError: throwOnError,
  }) as unknown as (key: string, values?: Record<string, unknown>) => string;
}

function formatter(locale: Locale) {
  return createFormatter({ locale, formats, timeZone: DEFAULT_TIME_ZONE, onError: throwOnError });
}

// A fixed instant: 2026-03-21T12:00:00Z (1 Farvardin, Nowruz 1405 in the Solar Hijri calendar).
const NOWRUZ = new Date(Date.UTC(2026, 2, 21, 12));
const SAMPLE_VALUES = {
  // Performance dashboard (P6-02).
  latest: 'Week of 3 Mar: 80%',
  worst: 'Friday 40%',
  count: 3,
  started: 4,
  met: 2,
  longest: 5,
  best: '3 Mar',
  hour: '09–10',
  value: 0.42,
  date: NOWRUZ,
  time: NOWRUZ,
  seconds: 5,
  hours: 2,
  minutes: 7,
  min: 8,
  max: 128,
  email: 'sara@example.com',
  requestId: 'req-1',
  browser: 'Firefox',
  os: 'Android',
  client: 'Firefox on Android',
  days: 180,
  ago: '5 minutes ago',
  when: 'Mar 21, 2026, 3:30 PM',
  done: '6,240',
  target: '8,000',
  // Template library and onboarding (P3-10).
  category: 'Health',
  step: 1,
  total: 4,
  // Habit matrix (P3-07).
  unit: 'pages',
  habit: 'Read',
  rate: '80%',
  completed: 4,
  scheduled: 6,
  kind: 'week',
  day: 'Sat, Mar 21',
  // Habit detail page (P3-09).
  from: 'Sat, Mar 21',
  to: 'Sun, Mar 22',
  missed: 2,
  skipped: 1,
  judged: 6,
  period: 'week',
  title: 'Weekly consistency',
  // Goals (P4-01).
  goal: 'Run a marathon',
  task: 'File taxes',
  priority: 'High',
  status: 'In progress',
  due: 'Sat, Mar 21, 2026',
  // Goal milestones and progress (P4-02).
  amount: '12.5 km',
  current: '50 km',
  percent: '25%',
  // Goal links (P4-03): the linked habit or task's name.
  name: 'Morning run',
  // Task recurrence and reminders (P4-05).
  interval: 2,
  list: 'Monday and Thursday',
  monthDay: 15,
  ordinal: 'second',
  weekday: 'Monday',
  month: 'March',
  text: 'Every week on Monday',
  until: 'Sat, Mar 21',
  // Planner (P4-07).
  available: '8 h',
  planned: '2 h 30 min',
  free: '5 h 30 min',
  names: 'Deep work, Call',
  start: '09:00',
  end: '10:30',
  type: 'Overlap',
  before: '10 min',
  after: '5 min',
  clock: '24:59',
  field: 'Focus (minutes)',
  // Eisenhower matrix (P4-08): a quadrant's name.
  zone: 'Do first',
  // Reviews (P4-09).
  doneCount: 3,
  plannedCount: 4,
  unplannedCount: 1,
  ratio: 0.75,
  notDone: '30 min',
  estimated: '1 h',
  actual: '1 h 15 min',
  blocks: 2,
  focus: 'Finish the report',
  n: 2,
  // Schedule suggestions (P4-10).
  reasons: 'due today · high priority',
  reason: 'no free slot long enough is left',
  // Recommendation lifecycle (P6-04).
  note: 'Not this month',
  duration: '30 min',
  // Wellbeing (P5-05): a metric's name.
  metric: 'Mood',
  // Insights (P6-03): numbers only, plus a weekday name from the catalogue.
  completedCount: 4,
  judgedCount: 12,
  share: 0.33,
  otherShare: 0.9,
  recentShare: 0.72,
  earlierShare: 0.93,
  recentJudged: 112,
  earlierJudged: 84,
  targetShare: 0.5,
  weeks: 4,
  overdueCount: 3,
  dueSoonCount: 4,
  horizonDays: 7,
  perWeek: 1.5,
  targetCount: 2,
  sampleSize: 28,
  periods: 4,
  // Improvement experiments (P6-05).
  points: 10,
  result: '80%',
  baseline: '50%',
  of: 14,
  rule: 'Completion: 80% or higher',
  // Generated reviews (P6-06).
  sessions: 3,
  otherRatio: 0.9,
  // Rich-text tags (`t.rich`): the landing page emphasises one phrase per headline (ADR-0033).
  em: (chunks: string[]) => chunks.join(''),
  // AI coach settings (P7-03).
  used: '3',
  limit: '40',
  tokens: '420',
  // AI coach screen (P7-05): a tool action's machine-readable error code.
  code: 'not_found',
  // Offline queue (P8-02): waiting and refused writes.
  pending: 2,
  failed: 1,
  // P8-03 sync conflicts.
  mine: 'Done',
  theirs: 'In progress',
  // P8-04 notifications.
  channel: 'Push',
  timeZone: 'Asia/Tehran',
  // P9-08 part 2 billing page (ADR-0100).
  price: '$4.99',
  plan: 'Pro',
  id: 'pay-1',
};

/** Rich-text tag names used by a message (`<em>…</em>` → `['em']`). */
function richTags(message: string): string[] {
  return [...message.matchAll(/<([a-z]+)>/g)].map((m) => m[1] ?? '').sort();
}

describe('locale config', () => {
  it('maps Persian to RTL and English to LTR', () => {
    expect(getDirection('fa')).toBe('rtl');
    expect(getDirection('en')).toBe('ltr');
  });

  it('validates locale segments', () => {
    expect(isLocale('fa')).toBe(true);
    expect(isLocale('en')).toBe(true);
    expect(isLocale('de')).toBe(false);
    expect(locales).toContain(defaultLocale);
  });

  it('parses route segments with the shared locale schema', () => {
    expect(parseLocale('fa')).toBe('fa');
    expect(parseLocale('en')).toBe('en');
    expect(parseLocale('de')).toBeNull();
    expect(parseLocale('FA')).toBeNull();
    expect(parseLocale('')).toBeNull();
  });

  it('routes with the shared locales and default, always prefixed, with detection on', () => {
    expect([...routing.locales]).toEqual([...locales]);
    expect(routing.defaultLocale).toBe(defaultLocale);
    expect(routing.localePrefix).toBe('always');
    expect(routing.localeDetection).toBe(true);
  });
});

describe('message catalogues (missing or mismatched translations fail CI)', () => {
  const reference = new Map(entries(messages.en));

  it.each(locales)('%s has exactly the reference keys', (locale) => {
    expect(
      entries(messages[locale])
        .map(([k]) => k)
        .sort(),
    ).toEqual([...reference.keys()].sort());
  });

  it.each(locales)('%s has a non-empty string for every key', (locale) => {
    for (const [key, value] of entries(messages[locale])) {
      expect(typeof value, key).toBe('string');
      expect((value as string).trim(), key).not.toBe('');
    }
  });

  it.each(locales)('%s uses the same ICU arguments as the reference for every key', (locale) => {
    for (const [key, value] of entries(messages[locale])) {
      expect(icuArguments(value as string), key).toEqual(
        icuArguments(reference.get(key) as string),
      );
    }
  });

  it.each(locales)('%s: every message is valid ICU and formats without error', (locale) => {
    const t = translator(locale);
    for (const [key] of entries(messages[locale])) {
      expect(t(key, SAMPLE_VALUES), key).not.toBe('');
    }
  });

  it.each(locales)('%s uses the same rich-text tags as the reference, and only <em>', (locale) => {
    for (const [key, value] of entries(messages[locale])) {
      const tags = richTags(value as string);
      expect(tags, key).toEqual(richTags(reference.get(key) as string));
      for (const tag of tags) expect(tag, key).toBe('em');
    }
  });

  it('a missing key is an error, not a silent fallback', () => {
    expect(() => translator('fa')('home.doesNotExist')).toThrow(/MISSING_MESSAGE/);
  });
});

describe('formatting (Intl through next-intl)', () => {
  it('uses Persian digits and separators in fa, Latin in en', () => {
    expect(formatter('fa').number(1234567)).toBe('۱٬۲۳۴٬۵۶۷');
    expect(formatter('en').number(1234567)).toBe('1,234,567');
    expect(formatter('fa').number(0.42, 'percent')).toBe('۴۲٪');
    expect(formatter('en').number(0.42, 'percent')).toBe('42%');
    // `getIntlLocale` (used outside React, e.g. by the API) agrees with the route locale.
    expect(new Intl.NumberFormat(getIntlLocale('fa')).format(123)).toBe('۱۲۳');
  });

  it('formats dates per locale: Solar Hijri with Persian digits in fa, Gregorian in en', () => {
    expect(formatter('en').dateTime(NOWRUZ, 'long')).toBe('March 21, 2026');
    const fa = formatter('fa').dateTime(NOWRUZ, 'long');
    expect(fa).toMatch(/۱۴۰۵/); // year 1405 (interim calendar default — ROADMAP decision #8)
    expect(fa).toMatch(/فروردین/); // month Farvardin
    expect(fa).not.toMatch(/[0-9]/);
  });

  it('formats dates in the configured time zone', () => {
    expect(DEFAULT_TIME_ZONE).toBe('UTC');
    const lateUtc = new Date(Date.UTC(2026, 2, 20, 23, 30));
    expect(formatter('en').dateTime(lateUtc, 'time')).toBe('11:30 PM');
  });

  it('applies ICU plural rules per locale', () => {
    const en = translator('en');
    const fa = translator('fa');
    expect(en('common.days', { count: 1 })).toBe('1 day');
    expect(en('common.days', { count: 3 })).toBe('3 days');
    expect(fa('common.days', { count: 1 })).toBe('۱ روز');
    expect(fa('common.days', { count: 3 })).toBe('۳ روز');
  });

  it('interpolates named formats inside messages', () => {
    expect(translator('en')('home.today', { date: NOWRUZ })).toBe('Today is March 21, 2026.');
    expect(translator('fa')('home.today', { date: NOWRUZ })).toMatch(/^امروز .*۱۴۰۵ است\.$/);
  });
});

describe('analytics metric labels (P6-01, ADR-0055)', () => {
  it('every registry metric has a name in every locale', () => {
    for (const locale of locales) {
      const flat = new Map(entries(messages[locale] as Catalogue));
      for (const id of ANALYTICS_METRIC_IDS) {
        const [family, name] = id.split('.') as [string, string];
        const key = `analytics.metrics.${family}.${name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())}`;
        expect(typeof flat.get(key), `${locale} ${key}`).toBe('string');
      }
    }
  });
});
