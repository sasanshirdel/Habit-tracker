import { z } from 'zod';
import {
  HABIT_LIMITS,
  habitCategoryNameSchema,
  habitColorTokenSchema,
  habitCreateSchema,
  habitDescriptionSchema,
  habitIconTokenSchema,
  habitNameSchema,
  habitPaletteColorSchema,
  habitPreferredTimeSchema,
  habitScheduleRuleDraftSchema,
  habitTargetSchema,
  habitTypeSchema,
  habitUnitSchema,
  type HabitColorToken,
  type HabitCreateInput,
  type HabitScheduleRuleDraft,
  type HabitTarget,
  type HabitTypeValue,
} from './habits.js';

/**
 * The habit template library (backlog P3-10, ADR-0038): versioned, code-defined seed data — no
 * database table. Every template maps onto {@link habitCreateSchema} (type, target and unit,
 * schedule, grace days, colour, icon) and carries its copy in English and Persian. Seeds hold no
 * personal data: generic names and descriptions only. Bump {@link HABIT_TEMPLATES_VERSION} when a
 * template changes or disappears, so clients and caches can tell.
 */
export const HABIT_TEMPLATES_VERSION = 1;

/** The template categories (PRD §3.1 "Habit Templates"), in display order. */
export const HABIT_TEMPLATE_CATEGORY_IDS = [
  'health',
  'fitness',
  'learning',
  'mindfulness',
  'productivity',
  'finance',
  'personal_development',
  'relationships',
] as const;
export type HabitTemplateCategoryId = (typeof HABIT_TEMPLATE_CATEGORY_IDS)[number];

/** Rough daily effort of a template: 1 ≈ under 5 minutes, 2 ≈ 5–20, 3 ≈ more. */
export const HABIT_TEMPLATE_EFFORTS = [1, 2, 3] as const;
export type HabitTemplateEffort = (typeof HABIT_TEMPLATE_EFFORTS)[number];

export const HABIT_TEMPLATE_LOCALES = ['en', 'fa'] as const;
export type HabitTemplateLocale = (typeof HABIT_TEMPLATE_LOCALES)[number];

/** Copy of one template in one language. `unit` is required exactly when the type has one. */
export interface HabitTemplateText {
  name: string;
  description: string;
  unit: string | null;
}

export interface HabitTemplateCategory {
  id: HabitTemplateCategoryId;
  icon: string;
  color: HabitColorToken;
  /** The category name a habit added from this category is filed under. */
  name: Record<HabitTemplateLocale, string>;
}

export interface HabitTemplate {
  /** Stable id, `<category>.<slug>`. */
  id: string;
  category: HabitTemplateCategoryId;
  effort: HabitTemplateEffort;
  /** Proposed by the onboarding starter routine (ADR-0038). */
  starter: boolean;
  type: HabitTypeValue;
  schedule: HabitScheduleRuleDraft;
  target: HabitTarget | null;
  graceDays: number;
  icon: string;
  color: HabitColorToken;
  /** Suggested local time, `HH:MM`; the onboarding answer may replace it. */
  preferredTime: string | null;
  text: Record<HabitTemplateLocale, HabitTemplateText>;
}

const daily = { kind: 'daily' } as const;
const weekdays = (...days: number[]): HabitScheduleRuleDraft => ({
  kind: 'weekdays',
  daysOfWeek: days,
});
const perWeek = (times: number): HabitScheduleRuleDraft => ({
  kind: 'times_per_period',
  timesPerPeriod: times,
  period: 'week',
});
const atLeast = (value: number): HabitTarget => ({ comparison: 'at_least', value });
const atMost = (value: number): HabitTarget => ({ comparison: 'at_most', value });
const minutes = (n: number) => n * 60;

export const HABIT_TEMPLATE_CATEGORIES: readonly HabitTemplateCategory[] = [
  { id: 'health', icon: 'heart', color: 'rose', name: { en: 'Health', fa: 'سلامت' } },
  { id: 'fitness', icon: 'dumbbell', color: 'orange', name: { en: 'Fitness', fa: 'تناسب اندام' } },
  { id: 'learning', icon: 'book', color: 'blue', name: { en: 'Learning', fa: 'یادگیری' } },
  {
    id: 'mindfulness',
    icon: 'leaf',
    color: 'teal',
    name: { en: 'Mindfulness', fa: 'ذهن‌آگاهی' },
  },
  {
    id: 'productivity',
    icon: 'timer',
    color: 'indigo',
    name: { en: 'Productivity', fa: 'بهره‌وری' },
  },
  { id: 'finance', icon: 'wallet', color: 'green', name: { en: 'Finance', fa: 'مالی' } },
  {
    id: 'personal_development',
    icon: 'sun',
    color: 'amber',
    name: { en: 'Personal development', fa: 'رشد فردی' },
  },
  {
    id: 'relationships',
    icon: 'users',
    color: 'pink',
    name: { en: 'Relationships', fa: 'روابط' },
  },
];

type TemplateSeed = Omit<HabitTemplate, 'graceDays' | 'preferredTime' | 'target' | 'starter'> &
  Partial<Pick<HabitTemplate, 'graceDays' | 'preferredTime' | 'target' | 'starter'>>;

const seed = (t: TemplateSeed): HabitTemplate => ({
  graceDays: 0,
  preferredTime: null,
  target: null,
  starter: false,
  ...t,
});

const text = (
  en: [string, string, string?],
  fa: [string, string, string?],
): Record<HabitTemplateLocale, HabitTemplateText> => ({
  en: { name: en[0], description: en[1], unit: en[2] ?? null },
  fa: { name: fa[0], description: fa[1], unit: fa[2] ?? null },
});

export const HABIT_TEMPLATES: readonly HabitTemplate[] = [
  // ── Health ──────────────────────────────────────────────────────────────────────────────────
  seed({
    id: 'health.drink-water',
    category: 'health',
    effort: 1,
    starter: true,
    type: 'numeric',
    schedule: daily,
    target: atLeast(8),
    icon: 'droplet',
    color: 'sky',
    text: text(
      ['Drink water', 'Keep a bottle nearby and sip through the day.', 'glasses'],
      ['آب بنوشید', 'یک بطری آب کنار دستتان بگذارید و در طول روز بنوشید.', 'لیوان'],
    ),
  }),
  seed({
    id: 'health.sleep-by-11',
    category: 'health',
    effort: 1,
    starter: true,
    type: 'binary',
    schedule: daily,
    graceDays: 1,
    icon: 'moon',
    color: 'indigo',
    preferredTime: '23:00',
    text: text(
      ['In bed by 11', 'A regular bedtime makes mornings easier.'],
      ['خواب تا ساعت ۱۱', 'ساعت خواب منظم، صبح‌ها را سبک‌تر می‌کند.'],
    ),
  }),
  seed({
    id: 'health.fruit-veg',
    category: 'health',
    effort: 1,
    type: 'numeric',
    schedule: daily,
    target: atLeast(5),
    icon: 'apple',
    color: 'lime',
    text: text(
      ['Eat fruit and vegetables', 'Aim for a few colourful portions a day.', 'portions'],
      ['میوه و سبزی بخورید', 'هر روز چند وعده میوه و سبزی رنگارنگ.', 'وعده'],
    ),
  }),
  seed({
    id: 'health.no-sugary-drinks',
    category: 'health',
    effort: 1,
    type: 'negative',
    schedule: daily,
    target: atMost(0),
    icon: 'coffee',
    color: 'red',
    text: text(
      ['No sugary drinks', 'Swap soft drinks for water or tea.'],
      ['بدون نوشیدنی شیرین', 'به جای نوشابه، آب یا چای بنوشید.'],
    ),
  }),
  // ── Fitness ─────────────────────────────────────────────────────────────────────────────────
  seed({
    id: 'fitness.walk',
    category: 'fitness',
    effort: 2,
    starter: true,
    type: 'duration',
    schedule: daily,
    target: atLeast(minutes(20)),
    graceDays: 1,
    icon: 'footprints',
    color: 'green',
    text: text(
      ['Go for a walk', 'An easy walk outside — any pace counts.'],
      ['پیاده‌روی', 'یک پیاده‌روی سبک در هوای آزاد؛ با هر سرعتی که راحتید.'],
    ),
  }),
  seed({
    id: 'fitness.workout',
    category: 'fitness',
    effort: 3,
    type: 'frequency',
    schedule: perWeek(3),
    icon: 'dumbbell',
    color: 'orange',
    text: text(
      ['Work out', 'Strength, cardio or a class — three sessions a week.'],
      ['ورزش', 'هفته‌ای سه جلسه: بدنسازی، هوازی یا کلاس گروهی.'],
    ),
  }),
  seed({
    id: 'fitness.stretch',
    category: 'fitness',
    effort: 1,
    starter: true,
    type: 'duration',
    schedule: daily,
    target: atLeast(minutes(5)),
    icon: 'smile',
    color: 'amber',
    text: text(
      ['Stretch', 'A few minutes of gentle stretching.'],
      ['حرکات کششی', 'چند دقیقه نرمش آرام برای بدن.'],
    ),
  }),
  seed({
    id: 'fitness.steps',
    category: 'fitness',
    effort: 2,
    type: 'numeric',
    schedule: daily,
    target: atLeast(7000),
    icon: 'footprints',
    color: 'teal',
    text: text(
      ['Daily steps', 'Count your steps with your phone or watch.', 'steps'],
      ['قدم‌های روزانه', 'قدم‌هایتان را با گوشی یا ساعت بشمارید.', 'قدم'],
    ),
  }),
  seed({
    id: 'fitness.bike',
    category: 'fitness',
    effort: 3,
    type: 'frequency',
    schedule: perWeek(2),
    icon: 'bike',
    color: 'cyan',
    text: text(
      ['Ride a bike', 'Twice a week, for fun or for errands.'],
      ['دوچرخه‌سواری', 'هفته‌ای دو بار، برای تفریح یا کارهای روزمره.'],
    ),
  }),
  // ── Learning ────────────────────────────────────────────────────────────────────────────────
  seed({
    id: 'learning.read',
    category: 'learning',
    effort: 2,
    starter: true,
    type: 'numeric',
    schedule: daily,
    target: atLeast(10),
    icon: 'book',
    color: 'blue',
    text: text(
      ['Read', 'A few pages of any book you enjoy.', 'pages'],
      ['کتاب خواندن', 'چند صفحه از هر کتابی که دوست دارید.', 'صفحه'],
    ),
  }),
  seed({
    id: 'learning.language',
    category: 'learning',
    effort: 2,
    starter: true,
    type: 'duration',
    schedule: daily,
    target: atLeast(minutes(15)),
    graceDays: 1,
    icon: 'brain',
    color: 'violet',
    text: text(
      ['Practise a language', 'Lessons, flashcards or a podcast in the language you are learning.'],
      ['تمرین زبان', 'درس، فلش‌کارت یا پادکست به زبانی که یاد می‌گیرید.'],
    ),
  }),
  seed({
    id: 'learning.course',
    category: 'learning',
    effort: 3,
    type: 'frequency',
    schedule: perWeek(3),
    icon: 'pen',
    color: 'indigo',
    text: text(
      ['Study a course', 'Make steady progress on a course or skill.'],
      ['مطالعهٔ یک دوره', 'یک دوره یا مهارت را قدم‌به‌قدم پیش ببرید.'],
    ),
  }),
  seed({
    id: 'learning.instrument',
    category: 'learning',
    effort: 2,
    type: 'duration',
    schedule: weekdays(1, 3, 5),
    target: atLeast(minutes(20)),
    icon: 'music',
    color: 'purple',
    text: text(
      ['Practise an instrument', 'Short, regular practice beats long, rare sessions.'],
      ['تمرین ساز', 'تمرین کوتاه و منظم بهتر از تمرین طولانی و گاه‌به‌گاه است.'],
    ),
  }),
  // ── Mindfulness ─────────────────────────────────────────────────────────────────────────────
  seed({
    id: 'mindfulness.meditate',
    category: 'mindfulness',
    effort: 1,
    starter: true,
    type: 'duration',
    schedule: daily,
    target: atLeast(minutes(5)),
    graceDays: 1,
    icon: 'leaf',
    color: 'teal',
    text: text(
      ['Meditate', 'Sit quietly and follow your breath.'],
      ['مراقبه', 'آرام بنشینید و به نفس‌هایتان توجه کنید.'],
    ),
  }),
  seed({
    id: 'mindfulness.gratitude',
    category: 'mindfulness',
    effort: 1,
    starter: true,
    type: 'binary',
    schedule: daily,
    icon: 'pen',
    color: 'amber',
    preferredTime: '21:30',
    text: text(
      ['Write three good things', 'Note three things you are grateful for today.'],
      ['سه اتفاق خوب', 'سه چیزی را که امروز بابتش قدردانید یادداشت کنید.'],
    ),
  }),
  seed({
    id: 'mindfulness.screen-free-evening',
    category: 'mindfulness',
    effort: 2,
    type: 'binary',
    schedule: weekdays(1, 2, 3, 4, 5),
    icon: 'moon',
    color: 'slate',
    preferredTime: '22:00',
    text: text(
      ['Screen-free hour before bed', 'Put the phone away an hour before sleeping.'],
      ['یک ساعت بی‌صفحه پیش از خواب', 'یک ساعت پیش از خواب گوشی را کنار بگذارید.'],
    ),
  }),
  // ── Productivity ────────────────────────────────────────────────────────────────────────────
  seed({
    id: 'productivity.plan-day',
    category: 'productivity',
    effort: 1,
    starter: true,
    type: 'binary',
    schedule: weekdays(1, 2, 3, 4, 5),
    icon: 'list',
    color: 'indigo',
    preferredTime: '08:30',
    text: text(
      ['Plan the day', 'Pick the three things that matter most today.'],
      ['برنامه‌ریزی روز', 'سه کار مهم امروز را انتخاب کنید.'],
    ),
  }),
  seed({
    id: 'productivity.deep-work',
    category: 'productivity',
    effort: 3,
    type: 'duration',
    schedule: weekdays(1, 2, 3, 4, 5),
    target: atLeast(minutes(60)),
    icon: 'timer',
    color: 'violet',
    text: text(
      ['Deep work block', 'Focused time on one task, notifications off.'],
      ['کار عمیق', 'زمانی متمرکز روی یک کار، با اعلان‌های خاموش.'],
    ),
  }),
  seed({
    id: 'productivity.inbox-zero',
    category: 'productivity',
    effort: 2,
    type: 'frequency',
    schedule: perWeek(2),
    icon: 'check',
    color: 'sky',
    text: text(
      ['Clear the inbox', 'Sort, answer or archive until nothing is waiting.'],
      ['خالی کردن صندوق ایمیل', 'مرتب کنید، پاسخ دهید یا بایگانی کنید تا چیزی معطل نماند.'],
    ),
  }),
  seed({
    id: 'productivity.tidy-desk',
    category: 'productivity',
    effort: 1,
    type: 'binary',
    schedule: weekdays(5),
    icon: 'check',
    color: 'slate',
    text: text(
      ['Tidy your workspace', 'End the week with a clear desk.'],
      ['مرتب کردن میز کار', 'هفته را با میزی مرتب تمام کنید.'],
    ),
  }),
  // ── Finance ─────────────────────────────────────────────────────────────────────────────────
  seed({
    id: 'finance.track-spending',
    category: 'finance',
    effort: 1,
    starter: true,
    type: 'binary',
    schedule: daily,
    graceDays: 1,
    icon: 'wallet',
    color: 'green',
    preferredTime: '21:00',
    text: text(
      ['Track spending', 'Write down what you spent today.'],
      ['ثبت هزینه‌ها', 'خرج‌های امروز را یادداشت کنید.'],
    ),
  }),
  seed({
    id: 'finance.no-impulse-buys',
    category: 'finance',
    effort: 1,
    type: 'negative',
    schedule: daily,
    target: atMost(0),
    icon: 'wallet',
    color: 'red',
    text: text(
      ['No impulse buys', 'Wait a day before buying anything unplanned.'],
      ['خرید هیجانی ممنوع', 'پیش از هر خرید برنامه‌ریزی‌نشده یک روز صبر کنید.'],
    ),
  }),
  seed({
    id: 'finance.weekly-budget',
    category: 'finance',
    effort: 2,
    type: 'binary',
    schedule: weekdays(7),
    icon: 'pen',
    color: 'lime',
    text: text(
      ['Review the budget', 'A weekly look at income, spending and savings.'],
      ['مرور بودجه', 'نگاهی هفتگی به درآمد، هزینه‌ها و پس‌انداز.'],
    ),
  }),
  // ── Personal development ────────────────────────────────────────────────────────────────────
  seed({
    id: 'personal_development.journal',
    category: 'personal_development',
    effort: 2,
    starter: true,
    type: 'binary',
    schedule: daily,
    graceDays: 1,
    icon: 'pen',
    color: 'amber',
    text: text(
      ['Journal', 'A few lines about your day and how you feel.'],
      ['روزنوشت', 'چند خط دربارهٔ روزتان و حالی که دارید.'],
    ),
  }),
  seed({
    id: 'personal_development.early-rise',
    category: 'personal_development',
    effort: 2,
    type: 'binary',
    schedule: weekdays(1, 2, 3, 4, 5),
    icon: 'sun',
    color: 'yellow',
    preferredTime: '06:30',
    text: text(
      ['Wake up early', 'Start the day before the rush.'],
      ['سحرخیزی', 'روز را پیش از شلوغی شروع کنید.'],
    ),
  }),
  seed({
    id: 'personal_development.reflect',
    category: 'personal_development',
    effort: 2,
    type: 'binary',
    schedule: weekdays(7),
    icon: 'brain',
    color: 'purple',
    text: text(
      ['Weekly reflection', 'What went well, and what will you try next week?'],
      ['مرور هفته', 'چه چیزی خوب پیش رفت و هفتهٔ بعد چه چیزی را امتحان می‌کنید؟'],
    ),
  }),
  // ── Relationships ───────────────────────────────────────────────────────────────────────────
  seed({
    id: 'relationships.reach-out',
    category: 'relationships',
    effort: 1,
    starter: true,
    type: 'frequency',
    schedule: perWeek(2),
    icon: 'users',
    color: 'pink',
    text: text(
      ['Reach out to someone', 'A call or message to a friend or relative.'],
      ['احوال‌پرسی', 'یک تماس یا پیام به دوست یا یکی از اعضای خانواده.'],
    ),
  }),
  seed({
    id: 'relationships.family-meal',
    category: 'relationships',
    effort: 2,
    type: 'frequency',
    schedule: perWeek(3),
    icon: 'heart',
    color: 'rose',
    text: text(
      ['Share a meal', 'Eat together, without phones at the table.'],
      ['غذا خوردن کنار هم', 'غذا را با هم بخورید، بدون گوشی سر سفره.'],
    ),
  }),
  seed({
    id: 'relationships.kind-act',
    category: 'relationships',
    effort: 1,
    type: 'binary',
    schedule: daily,
    icon: 'smile',
    color: 'orange',
    text: text(
      ['One kind act', 'A small kindness for someone else.'],
      ['یک کار مهربانانه', 'یک لطف کوچک در حق کسی.'],
    ),
  }),
];

/** One template's shape as the API serves it (both languages). */
export const habitTemplateTextSchema = z.strictObject({
  name: habitNameSchema,
  description: habitDescriptionSchema,
  unit: habitUnitSchema.nullable(),
});

/** Validates the static data (unit tests and the API run it; a broken seed fails fast). */
export const habitTemplateSchema = z.strictObject({
  id: z.string().regex(/^[a-z_]+\.[a-z0-9-]+$/),
  category: z.enum(HABIT_TEMPLATE_CATEGORY_IDS),
  effort: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  starter: z.boolean(),
  type: habitTypeSchema,
  schedule: habitScheduleRuleDraftSchema,
  target: habitTargetSchema.nullable(),
  graceDays: z.int().min(0).max(HABIT_LIMITS.graceDaysMax),
  icon: habitIconTokenSchema,
  color: habitPaletteColorSchema,
  preferredTime: habitPreferredTimeSchema.nullable(),
  text: z.strictObject({ en: habitTemplateTextSchema, fa: habitTemplateTextSchema }),
});

export const habitTemplateCategorySchema = z.strictObject({
  id: z.enum(HABIT_TEMPLATE_CATEGORY_IDS),
  icon: habitIconTokenSchema,
  color: habitColorTokenSchema,
  name: z.strictObject({ en: habitCategoryNameSchema, fa: habitCategoryNameSchema }),
});

export function habitTemplateById(id: string): HabitTemplate | undefined {
  return HABIT_TEMPLATES.find((t) => t.id === id);
}

export function habitTemplateCategoryOf(template: HabitTemplate): HabitTemplateCategory {
  return HABIT_TEMPLATE_CATEGORIES.find((c) => c.id === template.category)!;
}

/**
 * The `POST /habits` body a template describes in one language (no category: the caller files it
 * by name or id). `preferredTime` replaces the template's suggestion when given (`null` clears it).
 */
export function habitTemplateCreateInput(
  template: HabitTemplate,
  locale: HabitTemplateLocale,
  options: { preferredTime?: string | null } = {},
): HabitCreateInput {
  const copy = template.text[locale];
  return {
    name: copy.name,
    description: copy.description,
    type: template.type,
    unit: copy.unit,
    schedule: template.schedule,
    target: template.target,
    graceDays: template.graceDays,
    icon: template.icon,
    color: template.color,
    preferredTime:
      options.preferredTime === undefined ? template.preferredTime : options.preferredTime,
  };
}

// ── Onboarding (ADR-0038) ───────────────────────────────────────────────────────────────────────

export const ONBOARDING_TIME_BUDGETS = ['light', 'moderate', 'ambitious'] as const;
export type OnboardingTimeBudget = (typeof ONBOARDING_TIME_BUDGETS)[number];
export const ONBOARDING_TIMES_OF_DAY = ['morning', 'evening', 'anytime'] as const;
export type OnboardingTimeOfDay = (typeof ONBOARDING_TIMES_OF_DAY)[number];

export const ONBOARDING_STARTER_MIN = 3;
export const ONBOARDING_STARTER_MAX = 5;

const EFFORT_CAP: Record<OnboardingTimeBudget, HabitTemplateEffort> = {
  light: 1,
  moderate: 2,
  ambitious: 3,
};
const HABIT_COUNT: Record<OnboardingTimeBudget, number> = { light: 3, moderate: 4, ambitious: 5 };
const TIME_OF_DAY: Record<OnboardingTimeOfDay, string | null> = {
  morning: '07:30',
  evening: '20:30',
  anytime: null,
};

export interface OnboardingAnswers {
  focus: readonly HabitTemplateCategoryId[];
  budget: OnboardingTimeBudget;
  timeOfDay: OnboardingTimeOfDay;
}

export interface StarterHabit {
  template: HabitTemplate;
  /** The template's own suggested time, else the answer's time of day. */
  preferredTime: string | null;
}

/**
 * A realistic starter routine (3–5 habits) for the onboarding answers: starter templates of the
 * chosen focus areas within the time budget, taken round-robin across the areas so each is
 * represented, topped up from other starter templates when the areas offer too few. Deterministic.
 */
export function proposeStarterRoutine(answers: OnboardingAnswers): StarterHabit[] {
  const cap = EFFORT_CAP[answers.budget];
  const count = HABIT_COUNT[answers.budget];
  const fits = (t: HabitTemplate) => t.starter && t.effort <= cap;
  const focus = answers.focus.length > 0 ? answers.focus : ['health', 'mindfulness'];
  const queues = focus.map((category) =>
    HABIT_TEMPLATES.filter((t) => t.category === category && fits(t)),
  );
  const picked: HabitTemplate[] = [];
  for (let round = 0; picked.length < count; round++) {
    let added = false;
    for (const queue of queues) {
      const next = queue[round];
      if (next && picked.length < count) {
        picked.push(next);
        added = true;
      }
    }
    if (!added) break;
  }
  if (picked.length < ONBOARDING_STARTER_MIN) {
    for (const t of HABIT_TEMPLATES) {
      if (picked.length >= ONBOARDING_STARTER_MIN) break;
      if (t.starter && t.effort === 1 && !picked.includes(t)) picked.push(t);
    }
  }
  const time = TIME_OF_DAY[answers.timeOfDay];
  // A template with its own time (bedtime, morning planning) keeps it; the others take the answer.
  return picked.map((template) => ({
    template,
    preferredTime: template.preferredTime ?? time,
  }));
}

// ── Adding habits in one batch (`POST /habits/from-templates`, ADR-0038) ───────────────────────

/** Most habits one batch may add (the onboarding routine is at most 5). */
export const HABIT_BATCH_MAX_ITEMS = 10;

/**
 * One habit of a batch: a full {@link habitCreateSchema} body (customised by the user) plus the
 * name of the category to file it under — reused case-insensitively when the user has one, created
 * otherwise. `categoryName` and `habit.categoryId` are mutually exclusive.
 */
export const habitBatchItemSchema = z
  .strictObject({
    habit: habitCreateSchema,
    categoryName: habitCategoryNameSchema.nullable().default(null),
    /** Provenance only (not stored): which template the habit came from. */
    templateId: z
      .string()
      .max(80)
      .regex(/^[a-z_]+\.[a-z0-9-]+$/)
      .nullable()
      .default(null),
  })
  .refine((v) => v.categoryName === null || v.habit.categoryId === null, {
    message: 'Give either categoryName or habit.categoryId',
    path: ['categoryName'],
  });

/**
 * `POST /habits/from-templates`: adds 1..10 habits atomically. `operationId` (client-generated once
 * per user action) makes a retry answer the first result instead of adding the habits twice.
 */
export const habitBatchCreateSchema = z.strictObject({
  operationId: z.uuid(),
  items: z.array(habitBatchItemSchema).min(1).max(HABIT_BATCH_MAX_ITEMS),
});
export type HabitBatchCreateInput = z.input<typeof habitBatchCreateSchema>;
export type HabitBatchCreateRequest = z.output<typeof habitBatchCreateSchema>;
