// @vitest-environment jsdom
import type {
  PlannerBlock,
  PlannerSuggestions,
  PlannerView as Plan,
  Task,
  UserPreferences,
} from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { PlannerView } from './planner-view';

// Backlog P4-10 (ADR-0048): "Suggest a schedule" — preview blocks with reasons in words, untick /
// re-time / remove, nothing written until "Apply N blocks", Cancel writes nothing, client-side
// overbooking checks, the 409 SUGGESTION_CONFLICT path, live-region announcements, fa digits.

const nav = vi.hoisted(() => ({ replace: vi.fn(), query: 'view=week&date=2030-01-07' }));
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: nav.replace, replace: nav.replace }),
  usePathname: () => '/planner',
  Link: ({ href, ...props }: { href: string }) => <a href={`/en${href}`} {...props} />,
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(nav.query) }));

const http = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));
vi.mock('@/lib/api/api', () => ({
  api: http,
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

const MON = '2030-01-07';
const B1 = '00000000-0000-4000-8000-0000000000b1';
const B2 = '00000000-0000-4000-8000-0000000000b2';
const T1 = '00000000-0000-4000-8000-0000000000a1';
const T2 = '00000000-0000-4000-8000-0000000000a2';

const block = (over: Partial<PlannerBlock> = {}): PlannerBlock => ({
  id: B1,
  date: MON,
  startMinute: 600,
  endMinute: 660,
  kind: 'focus',
  title: 'Deep work',
  notes: null,
  bufferBeforeMinutes: 0,
  bufferAfterMinutes: 0,
  taskId: null,
  task: null,
  version: 2,
  createdAt: '2030-01-01T00:00:00.000Z',
  updatedAt: '2030-01-01T00:00:00.000Z',
  ...over,
});

const task = (over: Partial<Task> = {}): Task => ({
  id: T1,
  parentId: null,
  categoryId: null,
  goalId: null,
  goal: null,
  title: 'Write report',
  notes: null,
  status: 'todo',
  priority: 'high',
  urgent: null,
  important: null,
  quadrant: null,
  startDate: null,
  dueDate: null,
  estimatedMinutes: 50,
  actualMinutes: null,
  completedAt: null,
  tags: [],
  checklist: [],
  recurrence: null,
  reminders: [],
  subtasks: { total: 0, completed: 0 },
  version: 1,
  archivedAt: null,
  deletedAt: null,
  createdAt: '2030-01-01T00:00:00.000Z',
  updatedAt: '2030-01-01T00:00:00.000Z',
  ...over,
});

let plan: Plan;
const days = (dates: string[]) =>
  dates.map((date, i) => ({
    date,
    weekday: i + 1,
    startMinute: 540,
    endMinute: 1020,
    availableMinutes: 480,
    plannedMinutes: 0,
    freeMinutes: 480,
    overCapacity: false,
  }));

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => undefined;
  globalThis.CSS ??= { escape: (s: string) => s } as unknown as typeof CSS;
});

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  nav.replace.mockReset();
  nav.query = 'view=week&date=2030-01-07';
  const prefs: UserPreferences = {
    locale: 'en',
    timezone: 'UTC',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  const week = Array.from({ length: 7 }, (_, i) => `2030-01-${String(7 + i).padStart(2, '0')}`);
  plan = {
    from: week[0]!,
    to: week[6]!,
    today: MON,
    timeZone: 'UTC',
    days: days(week),
    blocks: [
      block(),
      block({ id: B2, title: 'Call', kind: 'event', startMinute: 630, endMinute: 690, version: 1 }),
    ],
    conflicts: [{ type: 'overlap', date: MON, blockIds: [B1, B2] }],
    availability: {
      isDefault: true,
      days: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        weekday,
        startMinute: 540,
        endMinute: 1020,
      })),
    },
  };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/account/preferences') return prefs;
    if (path === '/planner') return plan;
    if (path === '/tasks') {
      return {
        data: [task(), task({ id: T2, title: 'Done thing', status: 'completed' })],
        truncated: false,
      };
    }
    throw new Error(`unexpected GET ${path}`);
  });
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
          <PlannerView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const T3 = '00000000-0000-4000-8000-0000000000a3';
let suggestions: PlannerSuggestions;

function setSuggestions() {
  suggestions = {
    date: MON,
    today: '2030-01-06',
    timeZone: 'UTC',
    startMinute: 540,
    endMinute: 1020,
    earliestStartMinute: 540,
    historyFactor: 1.25,
    blocks: [
      {
        taskId: T1,
        title: 'Write report',
        startMinute: 540,
        endMinute: 585,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 5,
        durationMinutes: 45,
        durationSource: 'estimate_adjusted',
        reasons: ['due_today', 'high_priority'],
      },
      {
        taskId: T2,
        title: 'Email Sara',
        startMinute: 690,
        endMinute: 720,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 5,
        durationMinutes: 30,
        durationSource: 'default',
        reasons: [],
      },
    ],
    unfit: [
      { taskId: T3, title: 'Big project', durationMinutes: 600, reason: 'too_long', reasons: [] },
    ],
    totals: {
      availableMinutes: 480,
      existingPlannedMinutes: 120,
      suggestedMinutes: 100,
      freeMinutesAfter: 260,
      consideredTasks: 3,
      alreadyPlannedTasks: 0,
    },
  };
}

beforeEach(() => {
  setSuggestions();
  const base = http.get.getMockImplementation()!;
  http.get.mockImplementation(async (path: string, options?: unknown) =>
    path === '/planner/suggestions' ? suggestions : base(path, options),
  );
});

async function openDialog() {
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole('button', { name: /suggest a schedule|پیشنهاد برنامه/i }),
  );
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(dialog.querySelectorAll('[data-suggestion-item]')).toHaveLength(2));
  return { user, dialog };
}

describe('schedule suggestions dialog (P4-10)', () => {
  it('shows preview blocks with reasons and writes nothing until applied; Cancel writes nothing', async () => {
    renderView();
    const { user, dialog } = await openDialog();
    expect(http.get).toHaveBeenCalledWith(
      '/planner/suggestions',
      expect.objectContaining({ query: { date: MON } }),
    );
    expect(dialog?.textContent).toContain('Suggested schedule for');
    expect(dialog?.textContent).toContain('Why: due today · high priority');
    expect(dialog?.textContent).toContain('Why: fits your free time');
    expect(dialog?.textContent).toContain('your estimate, adjusted by your history');
    expect(dialog?.textContent).toContain('125%');
    expect(dialog?.textContent).toContain('1 task didn’t fit');
    expect(dialog?.textContent).toContain(
      'Big project (10 h): longer than your whole available time',
    );
    expect(dialog.querySelectorAll('[data-suggestion-item]')[0]?.textContent).toContain(
      'Suggestion',
    );
    expect(dialog.querySelector('[data-suggestions-live]')?.textContent).toContain(
      '2 blocks suggested.',
    );
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(http.post).not.toHaveBeenCalled();
    expect(http.patch).not.toHaveBeenCalled();
    expect(http.put).not.toHaveBeenCalled();
  });

  it('applies only the ticked blocks with the edited times, then closes', async () => {
    http.post.mockImplementation(async (path: string) => {
      if (path !== '/planner/suggestions/apply') throw new Error(`unexpected POST ${path}`);
      return {
        date: MON,
        blocks: [block({ id: B2, kind: 'task', taskId: T2, title: 'Email Sara' })],
      };
    });
    renderView();
    const { user, dialog } = await openDialog();
    const [first, second] = [...dialog.querySelectorAll<HTMLElement>('[data-suggestion-item]')];
    await user.click(first!.querySelector<HTMLInputElement>('[data-suggestion-toggle]')!);
    expect(first!.getAttribute('data-suggestion-included')).toBe('false');
    expect(dialog.querySelector('[data-suggestions-live]')?.textContent).toContain(
      '“Write report” will not be applied.',
    );
    await user.selectOptions(second!.querySelector('[data-suggestion-start]')!, '900');
    expect(second!.querySelector<HTMLSelectElement>('[data-suggestion-end]')!.value).toBe('930');
    expect(dialog.querySelector('[data-suggestions-live]')?.textContent).toContain(
      '“Email Sara”: 15:00–15:30.',
    );
    const apply = screen.getByRole('button', { name: 'Apply 1 block' });
    await user.click(apply);
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith('/planner/suggestions/apply', {
        date: MON,
        blocks: [
          {
            taskId: T2,
            startMinute: 900,
            endMinute: 930,
            bufferBeforeMinutes: 0,
            bufferAfterMinutes: 5,
          },
        ],
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('Added 1 block to your plan.')).toBeTruthy();
  });

  it('flags an edit that would overbook and keeps Apply disabled', async () => {
    renderView();
    const { user, dialog } = await openDialog();
    const second = dialog.querySelectorAll<HTMLElement>('[data-suggestion-item]')[1]!;
    // 10:00 runs into "Deep work" (10:00–11:00).
    await user.selectOptions(second.querySelector('[data-suggestion-start]')!, '600');
    expect(second.querySelector('[data-suggestion-problem]')?.textContent).toContain(
      'Overlaps another block or buffer.',
    );
    expect(screen.getByRole('button', { name: 'Apply 2 blocks' }).hasAttribute('disabled')).toBe(
      true,
    );
    // Removing it clears the problem.
    await user.click(
      screen.getByRole('button', { name: 'Remove “Email Sara” from the suggestions' }),
    );
    expect(dialog.querySelectorAll('[data-suggestion-item]')).toHaveLength(1);
    expect(dialog.querySelector('[data-suggestions-live]')?.textContent).toContain(
      'Removed “Email Sara” from the suggestions.',
    );
    expect(screen.getByRole('button', { name: 'Apply 1 block' }).hasAttribute('disabled')).toBe(
      false,
    );
    // Nothing ticked: nothing to apply.
    await user.click(dialog.querySelector<HTMLInputElement>('[data-suggestion-toggle]')!);
    expect(screen.getByRole('button', { name: 'Apply blocks' }).hasAttribute('disabled')).toBe(
      true,
    );
    expect(http.post).not.toHaveBeenCalled();
  });

  it('explains a 409 SUGGESTION_CONFLICT and offers fresh suggestions', async () => {
    http.post.mockRejectedValue(new ApiError('SUGGESTION_CONFLICT', 'stale', { status: 409 }));
    renderView();
    const { user, dialog } = await openDialog();
    await user.click(screen.getByRole('button', { name: 'Apply 2 blocks' }));
    await waitFor(() => expect(dialog.querySelector('[data-suggestions-error]')).not.toBeNull());
    expect(dialog.querySelector('[data-suggestions-error]')?.textContent).toContain(
      'Your plan changed and the suggested blocks no longer fit.',
    );
    const calls = http.get.mock.calls.filter(([p]) => p === '/planner/suggestions').length;
    await user.click(screen.getByRole('button', { name: 'Get new suggestions' }));
    await waitFor(() =>
      expect(http.get.mock.calls.filter(([p]) => p === '/planner/suggestions').length).toBe(
        calls + 1,
      ),
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('reads in Persian with Persian digits', async () => {
    renderView('fa');
    const { dialog } = await openDialog();
    expect(dialog?.textContent).toContain('برنامهٔ پیشنهادی برای');
    expect(dialog?.textContent).toContain('چرا: سررسید امروز · اولویت بالا');
    expect(dialog.querySelector('[data-suggestion-item]')?.textContent).toContain('۰۹:۰۰–۰۹:۴۵');
    expect(dialog?.textContent).toContain('۱۲۵٪');
    expect(screen.getByRole('button', { name: 'اعمال ۲ بلوک' }).hasAttribute('disabled')).toBe(
      false,
    );
  });
});
