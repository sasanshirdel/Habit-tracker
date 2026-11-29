// @vitest-environment jsdom
import type { HabitWeek } from '@habit/shared-types';
import {
  HABIT_TEMPLATES,
  HABIT_TEMPLATE_LOCALES,
  habitTemplateCategoryOf,
} from '@habit/shared-validation';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { habitFormResolver } from '@/lib/habits/habit-form';
import { HABIT_ICON_TOKENS } from '@/lib/habits/icons';
import {
  ALL_TEMPLATE_CATEGORIES,
  TEMPLATE_CATEGORY,
  filterTemplates,
  searchKey,
  templateFormValues,
} from '@/lib/habits/templates';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { HabitsView } from './habits-view';
import { TODAY, week } from './test-fixtures';

// Backlog P3-10 (ADR-0038): the template library (filter, search, customise prefill, add) and the
// onboarding questionnaire (step logic, skip, starter routine, one batch request).

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock('@/lib/api/api', () => ({
  api: { get: http.get, post: http.post, patch: http.patch, delete: http.delete },
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

const t = messages.en.habits;
let current: HabitWeek;

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => undefined;
});

beforeEach(() => {
  localStorage.clear();
  current = week([], { summary: { scheduled: 0, completed: 0, rate: null } });
  for (const fn of Object.values(http)) fn.mockReset();
  http.get.mockImplementation(async (path: string) => {
    if (path === '/habits/week') return current;
    if (path === '/habit-categories')
      return { data: [], page: { nextCursor: null, hasMore: false, limit: 100 } };
    if (path === '/goals') return { data: [], truncated: false };
    throw new Error(`unexpected GET ${path}`);
  });
  http.post.mockResolvedValue({ habitIds: ['a'], categoriesCreated: 1, replayed: false });
});
afterEach(cleanup);

function renderView(locale: Locale = 'en') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={messages[locale]}
      formats={formats}
      timeZone="UTC"
    >
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <QueryClientProvider client={queryClient}>
          <HabitsView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

describe('template helpers', () => {
  it.each(
    HABIT_TEMPLATES.flatMap((tpl) => HABIT_TEMPLATE_LOCALES.map((l) => [tpl.id, l, tpl] as const)),
  )('%s (%s) prefills a form the shared schema accepts', async (_id, locale, template) => {
    const values = templateFormValues(template, locale, TODAY, []);
    expect(values.categoryId).toBe(TEMPLATE_CATEGORY);
    const result = await habitFormResolver({ ...values, categoryId: '' }, undefined, {} as never);
    expect(result.errors).toEqual({});
    expect(result.values).toMatchObject({
      name: template.text[locale].name,
      type: template.type,
      target: template.target,
      graceDays: template.graceDays,
    });
    expect(HABIT_ICON_TOKENS).toContain(template.icon);
  });

  it('reuses a category of the same name, case-insensitively', () => {
    const template = HABIT_TEMPLATES[0]!;
    const values = templateFormValues(template, 'en', TODAY, [
      { id: 'c1', name: 'health' } as never,
    ]);
    expect(values.categoryId).toBe('c1');
  });

  it('filters by category and searches name and description (Persian letters folded)', () => {
    expect(filterTemplates('en', 'finance', '')).toHaveLength(
      HABIT_TEMPLATES.filter((x) => x.category === 'finance').length,
    );
    expect(filterTemplates('en', ALL_TEMPLATE_CATEGORIES, 'DRINK WATER').map((x) => x.id)).toEqual([
      'health.drink-water',
    ]);
    expect(filterTemplates('fa', ALL_TEMPLATE_CATEGORIES, 'كتاب').length).toBeGreaterThan(0);
    expect(searchKey('مي‌خوانم')).toBe('میخوانم');
    expect(filterTemplates('en', 'fitness', 'zzz')).toEqual([]);
  });
});

describe('onboarding', () => {
  it('walks the questions, proposes a routine to edit, and adds it in one batch', async () => {
    const user = userEvent.setup();
    renderView();
    const section = await screen.findByRole('region', { name: t.onboarding.title });
    expect(section.getAttribute('data-onboarding')).toBe('focus');
    const next = () => within(section).getByRole('button', { name: t.onboarding.next });
    expect((next() as HTMLButtonElement).disabled).toBe(true);
    await user.click(within(section).getByRole('checkbox', { name: 'Fitness' }));
    await user.click(within(section).getByRole('checkbox', { name: 'Learning' }));
    await user.click(next());
    expect(section.getAttribute('data-onboarding')).toBe('budget');
    await user.click(
      within(section).getByRole('radio', { name: new RegExp(t.onboarding.budget.moderate) }),
    );
    await user.click(next());
    await user.click(within(section).getByRole('radio', { name: t.onboarding.time.evening }));
    await user.click(next());
    expect(section.getAttribute('data-onboarding')).toBe('review');
    const proposals = section.querySelectorAll('[data-onboarding-proposal]');
    expect(proposals).toHaveLength(4);
    // Untick one, rename another.
    await user.click(within(section).getByRole('checkbox', { name: 'Include “Stretch”' }));
    const name = within(proposals[0] as HTMLElement).getByRole('textbox');
    await user.clear(name);
    expect(
      (within(section).getByRole('button', { name: 'Add 3 habits' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.type(name, 'Evening walk');
    await user.click(within(section).getByRole('button', { name: 'Add 3 habits' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/habits/from-templates', expect.anything()),
    );
    const body = http.post.mock.calls[0]![1] as {
      operationId: string;
      items: {
        habit: { name: string; preferredTime: string | null };
        categoryName: string;
        templateId: string;
      }[];
    };
    expect(body.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.items.map((i) => i.templateId)).toEqual([
      'fitness.walk',
      'learning.read',
      'learning.language',
    ]);
    expect(body.items[0]).toMatchObject({
      categoryName: 'Fitness',
      habit: { name: 'Evening walk', preferredTime: '20:30' },
    });
    await waitFor(() => expect(localStorage.getItem('habit:onboarding')).toBe('completed'));
  });

  it('can be skipped on any step and does not come back', async () => {
    const user = userEvent.setup();
    renderView();
    const section = await screen.findByRole('region', { name: t.onboarding.title });
    await user.click(within(section).getByRole('checkbox', { name: 'Health' }));
    await user.click(within(section).getByRole('button', { name: t.onboarding.next }));
    await user.click(within(section).getByRole('button', { name: t.onboarding.skip }));
    expect(await screen.findByRole('heading', { name: t.empty.title })).toBeTruthy();
    expect(localStorage.getItem('habit:onboarding')).toBe('skipped');
    expect(http.post).not.toHaveBeenCalled();
    cleanup();
    renderView();
    expect(await screen.findByRole('heading', { name: t.empty.title })).toBeTruthy();
    expect(screen.queryByRole('region', { name: t.onboarding.title })).toBeNull();
  });

  it('is in Persian with Persian digits', async () => {
    renderView('fa');
    const section = await screen.findByRole('region', {
      name: messages.fa.habits.onboarding.title,
    });
    expect(within(section).getByText('گام ۱ از ۴')).toBeTruthy();
    expect(within(section).getByRole('checkbox', { name: 'ذهن‌آگاهی' })).toBeTruthy();
  });
});

describe('template library', () => {
  beforeEach(() => localStorage.setItem('habit:onboarding', 'skipped'));

  it('filters by category and search', async () => {
    const user = userEvent.setup();
    renderView();
    await user.click((await screen.findAllByRole('button', { name: t.templates.browse }))[0]!);
    const dialog = await screen.findByRole('dialog', { name: t.templates.title });
    const list = () => dialog.querySelectorAll('[data-template-id]');
    expect(list()).toHaveLength(HABIT_TEMPLATES.length);
    const finance = within(dialog).getByRole('button', { name: 'Finance' });
    await user.click(finance);
    expect(finance.getAttribute('aria-pressed')).toBe('true');
    expect([...list()].map((el) => el.getAttribute('data-template-id'))).toEqual(
      HABIT_TEMPLATES.filter((x) => x.category === 'finance').map((x) => x.id),
    );
    await user.click(within(dialog).getByRole('button', { name: t.templates.allCategories }));
    await user.type(within(dialog).getByRole('searchbox'), 'meditate');
    expect([...list()].map((el) => el.getAttribute('data-template-id'))).toEqual([
      'mindfulness.meditate',
    ]);
    await user.type(within(dialog).getByRole('searchbox'), 'xyz');
    expect(within(dialog).getByText(t.templates.noResults)).toBeTruthy();
  });

  it('opens a template prefilled in the habit dialog and adds the customised habit', async () => {
    const user = userEvent.setup();
    renderView();
    await user.click((await screen.findAllByRole('button', { name: t.templates.browse }))[0]!);
    const library = await screen.findByRole('dialog', { name: t.templates.title });
    await user.click(within(library).getByRole('button', { name: 'Customise “Drink water”' }));
    const dialog = await screen.findByRole('dialog', { name: t.form.templateTitle });
    const nameInput = within(dialog).getByLabelText(t.form.name) as HTMLInputElement;
    expect(nameInput.value).toBe('Drink water');
    expect((within(dialog).getByLabelText(t.form.type) as HTMLSelectElement).value).toBe('numeric');
    expect((within(dialog).getByLabelText(t.form.target) as HTMLInputElement).value).toBe('8');
    expect((within(dialog).getByLabelText(t.form.category) as HTMLSelectElement).value).toBe(
      TEMPLATE_CATEGORY,
    );
    await user.clear(nameInput);
    await user.type(nameInput, 'Drink more water');
    await user.clear(within(dialog).getByLabelText(t.form.target));
    await user.type(within(dialog).getByLabelText(t.form.target), '10');
    await user.click(within(dialog).getByRole('button', { name: t.form.create }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/habits/from-templates', expect.anything()),
    );
    const template = HABIT_TEMPLATES.find((x) => x.id === 'health.drink-water')!;
    expect(http.post.mock.calls[0]![1]).toMatchObject({
      items: [
        {
          templateId: 'health.drink-water',
          categoryName: habitTemplateCategoryOf(template).name.en,
          habit: {
            name: 'Drink more water',
            type: 'numeric',
            unit: 'glasses',
            target: { comparison: 'at_least', value: 10 },
            schedule: { kind: 'daily' },
            categoryId: null,
            color: 'sky',
            icon: 'droplet',
          },
        },
      ],
    });
  });
});
