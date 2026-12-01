// @vitest-environment jsdom
import type {
  JournalEntry,
  JournalEntryList,
  JournalEntrySummary,
  UserPreferences,
} from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { VOICE_CONSENT_KEY } from '@/lib/voice/consent';
import { resetDictationDetection } from '@/components/voice/dictation-button';
import { Highlighted } from './highlighted';
import { JournalView } from './journal-view';

// Backlog P5-03 (ADR-0051): the journal screen — list with highlighted search matches, filters in
// the URL, the month calendar with counts, the editor's autosave (create, then expectedVersion),
// the conflict choice, tags and mood, the empty states, and Persian digits / Solar Hijri in fa.

const nav = vi.hoisted(() => ({ go: vi.fn(), query: '' }));
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: nav.go, replace: nav.go }),
  usePathname: () => '/journal',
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

// Dictation (P5-06, ADR-0054): a fake Web Speech recogniser the tests drive.
class FakeSpeech {
  static last: FakeSpeech | null = null;
  lang = '';
  continuous = true;
  interimResults = false;
  maxAlternatives = 0;
  onstart: (() => void) | null = null;
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() {
    FakeSpeech.last = this;
  }
  start() {
    this.onstart?.();
  }
  stop() {
    this.onend?.();
  }
  abort() {
    this.onend?.();
  }
  say(text: string) {
    act(() => {
      this.onresult?.({
        resultIndex: 0,
        results: [Object.assign([{ transcript: text }], { isFinal: true })],
      });
    });
  }
}
function installFakeSpeech() {
  (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = FakeSpeech;
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  window.localStorage.setItem(VOICE_CONSENT_KEY, 'v1');
  resetDictationDetection();
}
function removeFakeSpeech() {
  delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
  window.localStorage.clear();
  resetDictationDetection();
}

const E1 = '00000000-0000-4000-8000-0000000000e1';
const T1 = '00000000-0000-4000-8000-0000000000a1';
const TODAY = new Date().toISOString().slice(0, 10);

const entry = (over: Partial<JournalEntry> = {}): JournalEntry => ({
  id: E1,
  entryDate: TODAY,
  title: 'Morning pages',
  body: 'Ran along the river.',
  mood: 4,
  tags: [{ id: T1, name: 'Running' }],
  version: 1,
  createdAt: '2026-12-01T06:00:00.000Z',
  updatedAt: '2026-12-01T06:00:00.000Z',
  ...over,
});

const summary = (over: Partial<JournalEntrySummary> = {}): JournalEntrySummary => {
  const { body, ...rest } = entry();
  return {
    ...rest,
    snippet: { text: body, ranges: [], cutStart: false, cutEnd: false },
    titleRanges: [],
    bodyLength: body.length,
    ...over,
  };
};

let prefs: UserPreferences;
let list: JournalEntryList;

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  nav.go.mockReset();
  nav.query = '';
  prefs = {
    locale: 'en',
    timezone: 'UTC',
    theme: 'system',
    calendar: 'gregorian',
    weekStart: 'monday',
  };
  list = { data: [summary()], page: { nextCursor: null, hasMore: false, limit: 20 } };
  http.get.mockImplementation(
    async (path: string, options?: { query?: Record<string, string> }) => {
      if (path === '/account/preferences') return prefs;
      if (path === '/journal/entries') return list;
      if (path === `/journal/entries/${E1}`) return entry();
      if (path === '/journal/tags') {
        return { data: [{ id: T1, name: 'Running', entryCount: 1, createdAt: entry().createdAt }] };
      }
      if (path === '/journal/calendar') {
        return {
          from: options?.query?.from,
          to: options?.query?.to,
          days: [{ date: TODAY, count: 2 }],
        };
      }
      throw new Error(`unexpected GET ${path}`);
    },
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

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
          <JournalView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

describe('Highlighted', () => {
  it('marks the given ranges and keeps the rest as text', () => {
    const { container } = render(
      <p>
        <Highlighted text="امروز با علي رفتم" ranges={[{ start: 9, end: 12 }]} />
      </p>,
    );
    expect(container.textContent).toBe('امروز با علي رفتم');
    expect([...container.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['علي']);
  });
});

describe('journal screen (P5-03)', () => {
  it('lists entries with tags and mood, and the calendar marks days with entries', async () => {
    renderView();
    const card = await screen.findByRole('button', { name: /Morning pages/ });
    expect(card.textContent).toContain('Ran along the river.');
    expect(card.textContent).toContain('#Running');
    expect(card.textContent).toContain('Mood: Good');
    const day = await screen.findByRole('button', { name: /: 2 entries$/ });
    expect(day.getAttribute('data-date')).toBe(TODAY);
    fireEvent.click(day);
    expect(nav.go).toHaveBeenLastCalledWith(`/journal?date=${TODAY}`, { scroll: false });
    expect(screen.getByText(/Your journal is private/)).toBeTruthy();
  });

  it('searches after typing stops and highlights matches from the server', async () => {
    const user = userEvent.setup();
    list = {
      data: [
        summary({
          title: 'کتاب‌خوانی',
          titleRanges: [{ start: 0, end: 4 }],
          snippet: {
            text: 'امروز با علي رفتم',
            ranges: [{ start: 9, end: 12 }],
            cutStart: false,
            cutEnd: true,
          },
        }),
      ],
      page: { nextCursor: null, hasMore: false, limit: 20 },
    };
    renderView();
    await user.type(await screen.findByLabelText('Search your journal'), 'علی');
    await waitFor(() =>
      expect(nav.go).toHaveBeenCalledWith('/journal?q=%D8%B9%D9%84%DB%8C', { scroll: false }),
    );
    const marks = [...document.querySelectorAll('[data-match]')].map((m) => m.textContent);
    expect(marks).toEqual(['کتاب', 'علي']);
    expect(document.querySelector('[data-snippet]')?.getAttribute('dir')).toBe('auto');
  });

  it('sends the URL filters to the API and shows the filtered empty state', async () => {
    nav.query = `q=run&tag=${T1}&mood=4&date=${TODAY}`;
    list = { data: [], page: { nextCursor: null, hasMore: false, limit: 20 } };
    renderView();
    expect(await screen.findByText('No entries match')).toBeTruthy();
    expect(http.get).toHaveBeenCalledWith('/journal/entries', {
      query: { q: 'run', tag: T1, mood: 4, from: TODAY, to: TODAY, limit: 20 },
      signal: expect.anything(),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(nav.go).toHaveBeenLastCalledWith('/journal', { scroll: false });
  });

  it('shows the empty state with a first-entry action', async () => {
    list = { data: [], page: { nextCursor: null, hasMore: false, limit: 20 } };
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: 'Write your first entry' }));
    expect(nav.go).toHaveBeenLastCalledWith('/journal?entry=new', { scroll: true });
  });

  it('autosaves a new entry (create), then edits with expectedVersion', async () => {
    const user = userEvent.setup();
    nav.query = 'entry=new';
    http.post.mockResolvedValue(entry({ title: null, body: 'Hello', tags: [], mood: null }));
    http.patch.mockResolvedValue(
      entry({ title: null, body: 'Hello world', tags: [], mood: 5, version: 2 }),
    );
    renderView();
    expect(await screen.findByRole('heading', { name: 'New entry' })).toBeTruthy();
    const body = screen.getByLabelText('Entry');
    expect(body.getAttribute('dir')).toBe('auto');
    await user.type(body, 'Hello');
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(http.post).toHaveBeenCalledWith('/journal/entries', {
      entryDate: TODAY,
      title: '',
      body: 'Hello',
      mood: null,
      tags: [],
    });
    expect(await screen.findByText('Saved')).toBeTruthy();
    await user.type(body, ' world');
    await user.click(screen.getByRole('button', { name: /Very good/ }));
    await waitFor(() => expect(http.patch).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(http.patch).toHaveBeenCalledWith(`/journal/entries/${E1}`, {
      expectedVersion: 1,
      entryDate: TODAY,
      title: '',
      body: 'Hello world',
      mood: 5,
      tags: [],
    });
  });

  it('dictates into the entry body and autosaves the text (P5-06)', async () => {
    installFakeSpeech();
    try {
      const user = userEvent.setup();
      nav.query = 'entry=new';
      http.post.mockResolvedValue(entry({ title: null, body: 'Ran far', tags: [], mood: null }));
      renderView();
      expect(await screen.findByRole('heading', { name: 'New entry' })).toBeTruthy();
      const body = screen.getByLabelText<HTMLTextAreaElement>('Entry');
      await user.type(body, 'Ran');
      await user.click(screen.getByRole('button', { name: messages.en.voice.start }));
      FakeSpeech.last!.say('far');
      expect(body.value).toBe('Ran far');
      await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1), { timeout: 3000 });
      expect(http.post).toHaveBeenCalledWith(
        '/journal/entries',
        expect.objectContaining({ body: 'Ran far' }),
      );
    } finally {
      removeFakeSpeech();
    }
  });

  it('adds and removes tags with the keyboard', async () => {
    const user = userEvent.setup();
    nav.query = `entry=${E1}`;
    http.patch.mockResolvedValue(entry({ version: 2 }));
    renderView();
    const input = await screen.findByLabelText('Tags', { selector: 'input' });
    await user.type(input, 'سفر{Enter}running{Enter}');
    const tags = screen.getByRole('list', { name: 'Tags' });
    expect(
      within(tags)
        .getAllByRole('listitem')
        .map((li) => li.getAttribute('data-tag')),
    ).toEqual(['Running', 'سفر']);
    await user.click(screen.getByRole('button', { name: 'Remove tag Running' }));
    await waitFor(() => expect(http.patch).toHaveBeenCalled(), { timeout: 3000 });
    expect(http.patch.mock.lastCall?.[1]).toMatchObject({ expectedVersion: 1, tags: ['سفر'] });
  });

  it('offers to load the newer version or keep mine on a conflict', async () => {
    const user = userEvent.setup();
    nav.query = `entry=${E1}`;
    http.patch
      .mockRejectedValueOnce(new ApiError('VERSION_CONFLICT', 'stale', { status: 409 }))
      .mockResolvedValueOnce(entry({ body: 'Mine', version: 4 }));
    renderView();
    const body = await screen.findByLabelText('Entry');
    await user.clear(body);
    await user.type(body, 'Mine');
    expect(
      await screen.findByText('This entry changed somewhere else', {}, { timeout: 3000 }),
    ).toBeTruthy();
    // Load the newer version: the server copy replaces the text.
    http.get.mockImplementation(async (path: string) => {
      if (path === '/account/preferences') return prefs;
      if (path === `/journal/entries/${E1}`) return entry({ body: 'Theirs', version: 3 });
      if (path === '/journal/tags') return { data: [] };
      throw new Error(`unexpected GET ${path}`);
    });
    await user.click(screen.getByRole('button', { name: 'Keep mine' }));
    await waitFor(() => expect(http.patch).toHaveBeenCalledTimes(2));
    expect(http.patch.mock.lastCall?.[1]).toMatchObject({ expectedVersion: 3, body: 'Mine' });
    expect(await screen.findByText('Saved')).toBeTruthy();
  });

  it('reloads the newer version on request', async () => {
    const user = userEvent.setup();
    nav.query = `entry=${E1}`;
    http.patch.mockRejectedValueOnce(new ApiError('VERSION_CONFLICT', 'stale', { status: 409 }));
    renderView();
    const body = await screen.findByLabelText('Entry');
    await user.type(body, '!');
    await screen.findByText('This entry changed somewhere else', {}, { timeout: 3000 });
    http.get.mockImplementation(async (path: string) => {
      if (path === `/journal/entries/${E1}`) return entry({ body: 'Theirs', version: 3 });
      if (path === '/account/preferences') return prefs;
      return { data: [] };
    });
    await user.click(screen.getByRole('button', { name: 'Load the newer version' }));
    await waitFor(() => expect((body as HTMLTextAreaElement).value).toBe('Theirs'));
    expect(http.patch).toHaveBeenCalledTimes(1);
  });

  it('deletes after confirmation with expectedVersion', async () => {
    const user = userEvent.setup();
    nav.query = `entry=${E1}`;
    http.delete.mockResolvedValue(undefined);
    renderView();
    await user.click(await screen.findByRole('button', { name: 'Delete entry' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(http.delete).toHaveBeenCalledWith(`/journal/entries/${E1}`, {
      query: { expectedVersion: 1 },
    });
    await waitFor(() => expect(nav.go).toHaveBeenLastCalledWith('/journal', { scroll: false }));
  });

  it('uses Persian digits and Solar Hijri months in fa', async () => {
    prefs = { ...prefs, locale: 'fa', calendar: 'solar_hijri', weekStart: 'saturday' };
    renderView('fa');
    const calendar = await screen.findByRole('region', { name: 'تقویم یادداشت‌ها' });
    const headers = within(calendar).getAllByRole('columnheader');
    expect(headers[0]!.textContent).toContain('ش');
    const day = await within(calendar).findByRole('button', { name: /۲ یادداشت/ });
    expect(day.textContent).toMatch(/^[۰-۹]+$/);
    expect(screen.getByText(/حال: خوب/)).toBeTruthy();
  });
});
