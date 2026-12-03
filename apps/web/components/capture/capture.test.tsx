// @vitest-environment jsdom
import type { Capture, CaptureList } from '@habit/shared-types';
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
import { InboxView } from './inbox-view';
import {
  CAPTURE_DRAFT_KEY,
  QuickCapture,
  QuickCaptureHeader,
  isCaptureShortcut,
} from './quick-capture';

// Backlog P5-04 (ADR-0052): the global capture dialog (shortcut, header button, phone button,
// Enter saves, Shift+Enter is a new line, the draft survives a failed save, focus returns) and
// the inbox (convert to a task or the journal, discard with undo, edit, RTL text).

vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/overview',
  Link: ({ href, ...props }: { href: string }) => <a href={`/en${href}`} {...props} />,
}));
vi.mock('@/lib/auth/session', () => ({
  useSession: () => ({ data: { status: 'signed-in', user: { email: 'a@example.test' } } }),
}));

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

const C1 = '00000000-0000-4000-8000-0000000000c1';
const T1 = '00000000-0000-4000-8000-0000000000a1';

const capture = (over: Partial<Capture> = {}): Capture => ({
  id: C1,
  text: 'Call the bank\nabout the card',
  status: 'inbox',
  convertedKind: null,
  convertedId: null,
  version: 1,
  createdAt: '2026-12-01T08:00:00.000Z',
  updatedAt: '2026-12-01T08:00:00.000Z',
  ...over,
});

let inbox: CaptureList;

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  window.sessionStorage.clear();
  inbox = {
    data: [capture()],
    page: { nextCursor: null, hasMore: false, limit: 50 },
    inboxCount: 1,
  };
  http.get.mockImplementation(async (path: string) => {
    if (path === '/captures') return inbox;
    throw new Error(`unexpected GET ${path}`);
  });
});
afterEach(() => cleanup());

function renderUi(ui: React.ReactNode, locale: Locale = 'en') {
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
          <main id="main" tabIndex={-1}>
            <input aria-label="Search" />
            {ui}
          </main>
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const en = messages.en;

describe('isCaptureShortcut', () => {
  const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);
  it('accepts Alt+N and a bare C by physical key, nothing else', () => {
    expect(isCaptureShortcut(key({ code: 'KeyN', altKey: true }))).toBe(true);
    expect(isCaptureShortcut(key({ code: 'KeyC', key: 'ز' }))).toBe(true);
    expect(isCaptureShortcut(key({ code: 'KeyN' }))).toBe(false);
    expect(isCaptureShortcut(key({ code: 'KeyC', ctrlKey: true }))).toBe(false);
    expect(isCaptureShortcut(key({ code: 'KeyC', metaKey: true }))).toBe(false);
    expect(isCaptureShortcut(key({ code: 'KeyN', altKey: true, shiftKey: true }))).toBe(false);
    expect(isCaptureShortcut(key({ code: 'KeyN', altKey: true, repeat: true }))).toBe(false);
  });
});

describe('QuickCapture', () => {
  it('opens with Alt+N, saves with Enter, keeps Shift+Enter as a new line, returns focus', async () => {
    const user = userEvent.setup();
    http.post.mockResolvedValue(capture({ text: 'buy milk\nand bread' }));
    renderUi(<QuickCapture />);
    const main = document.getElementById('main')!;
    main.focus();
    fireEvent.keyDown(document.body, { code: 'KeyN', key: 'n', altKey: true });
    const dialog = await screen.findByRole('dialog', { name: en.capture.title });
    const box = within(dialog).getByRole('textbox', { name: en.capture.textLabel });
    await waitFor(() => expect(document.activeElement).toBe(box));
    await user.type(box, 'buy milk{Shift>}{Enter}{/Shift}and bread');
    expect(http.post).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(CAPTURE_DRAFT_KEY)).toBe('buy milk\nand bread');
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(
        '/captures',
        { text: 'buy milk\nand bread' },
        // P8-02: the client operation id (read by the API from P8-03).
        { headers: { 'X-Operation-Id': expect.any(String) } },
      ),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await screen.findAllByText(en.capture.saved)).length).toBeGreaterThan(0);
    expect(window.sessionStorage.getItem(CAPTURE_DRAFT_KEY)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(main));
  });

  it('has no mic button where dictation is unsupported (jsdom has no Web Speech API)', async () => {
    const user = userEvent.setup();
    renderUi(<QuickCapture />);
    await user.click(screen.getByRole('button', { name: en.capture.open }));
    const dialog = await screen.findByRole('dialog', { name: en.capture.title });
    expect(within(dialog).queryByRole('button', { name: en.voice.start })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('dictates at the cursor; Escape stops listening and keeps the dialog open (P5-06)', async () => {
    installFakeSpeech();
    try {
      const user = userEvent.setup();
      renderUi(<QuickCapture />);
      await user.click(screen.getByRole('button', { name: en.capture.open }));
      const dialog = await screen.findByRole('dialog', { name: en.capture.title });
      const box = within(dialog).getByRole<HTMLTextAreaElement>('textbox', {
        name: en.capture.textLabel,
      });
      await user.type(box, 'call about');
      box.setSelectionRange(4, 4);
      await user.click(within(dialog).getByRole('button', { name: en.voice.start }));
      FakeSpeech.last!.say('the bank');
      expect(box.value).toBe('call the bank about');
      expect(window.sessionStorage.getItem(CAPTURE_DRAFT_KEY)).toBe('call the bank about');
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(within(dialog).getByRole('button', { name: en.voice.start })).toBeTruthy();
      expect(screen.getByRole('dialog', { name: en.capture.title })).toBeTruthy();
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    } finally {
      removeFakeSpeech();
    }
  });

  it('ignores the shortcut while typing in a field', async () => {
    renderUi(<QuickCapture />);
    const search = screen.getByRole('textbox', { name: 'Search' });
    search.focus();
    fireEvent.keyDown(search, { code: 'KeyC', key: 'c' });
    fireEvent.keyDown(search, { code: 'KeyN', key: 'n', altKey: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.keyDown(document.body, { code: 'KeyC', key: 'c' });
    expect(await screen.findByRole('dialog', { name: en.capture.title })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the draft after a failed save and sends it again on retry', async () => {
    const user = userEvent.setup();
    http.post
      .mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'offline'))
      .mockResolvedValueOnce(capture({ text: 'offline idea' }));
    renderUi(<QuickCapture />);
    await user.click(screen.getByRole('button', { name: en.capture.open }));
    const dialog = await screen.findByRole('dialog', { name: en.capture.title });
    await user.type(within(dialog).getByRole('textbox'), 'offline idea{Enter}');
    expect(await within(dialog).findByText(en.capture.failed)).toBeTruthy();
    expect(window.sessionStorage.getItem(CAPTURE_DRAFT_KEY)).toBe('offline idea');
    await user.click(within(dialog).getByRole('button', { name: en.capture.retry }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.sessionStorage.getItem(CAPTURE_DRAFT_KEY)).toBeNull();
  });

  it('restores an unsaved draft when the dialog opens again', async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem(CAPTURE_DRAFT_KEY, 'half a thought');
    renderUi(<QuickCapture />);
    await user.click(screen.getByRole('button', { name: en.capture.open }));
    const dialog = await screen.findByRole('dialog', { name: en.capture.title });
    expect((within(dialog).getByRole('textbox') as HTMLTextAreaElement).value).toBe(
      'half a thought',
    );
  });

  it('shows the header button and the inbox link with its count', async () => {
    inbox = { ...inbox, inboxCount: 3 };
    renderUi(<QuickCaptureHeader />);
    const link = await screen.findByRole('link', { name: 'Inbox: 3 notes waiting' });
    expect(link.getAttribute('href')).toBe('/en/inbox');
    const button = screen.getByRole('button', { name: /Capture/ });
    expect(button.getAttribute('aria-keyshortcuts')).toBe('Alt+N C');
  });
});

describe('InboxView', () => {
  it('makes a task and links to it', async () => {
    const user = userEvent.setup();
    http.post.mockResolvedValue({
      capture: capture({ status: 'converted', convertedKind: 'task', convertedId: T1, version: 2 }),
      kind: 'task',
      targetId: T1,
      entryDate: null,
    });
    renderUi(<InboxView />);
    await user.click(await screen.findByRole('button', { name: en.inbox.makeTask }));
    expect(http.post).toHaveBeenCalledWith(`/captures/${C1}/convert`, {
      kind: 'task',
      expectedVersion: 1,
    });
    const done = await screen.findByRole('list', { name: en.inbox.recent });
    expect(within(done).getByText(en.inbox.madeTask, { exact: false })).toBeTruthy();
    expect(within(done).getByRole('link', { name: en.inbox.openTasks }).getAttribute('href')).toBe(
      '/en/tasks',
    );
    expect(document.querySelector('[data-capture-announce]')?.textContent).toBe(en.inbox.madeTask);
  });

  it('adds to the journal and links to the entry', async () => {
    const user = userEvent.setup();
    http.post.mockResolvedValue({
      capture: capture({ status: 'converted', convertedKind: 'journal', convertedId: T1 }),
      kind: 'journal',
      targetId: T1,
      entryDate: '2026-12-01',
    });
    renderUi(<InboxView />);
    await user.click(await screen.findByRole('button', { name: en.inbox.addJournal }));
    const done = await screen.findByRole('list', { name: en.inbox.recent });
    expect(within(done).getByRole('link', { name: en.inbox.openEntry }).getAttribute('href')).toBe(
      `/en/journal?entry=${T1}`,
    );
  });

  it('discards and undoes the discard', async () => {
    const user = userEvent.setup();
    http.post.mockImplementation(async (path: string) =>
      path.endsWith('/discard')
        ? capture({ status: 'discarded', version: 2 })
        : capture({ status: 'inbox', version: 3 }),
    );
    renderUi(<InboxView />);
    await user.click(await screen.findByRole('button', { name: en.inbox.discard }));
    await user.click(await screen.findByRole('button', { name: en.inbox.undo }));
    expect(http.post).toHaveBeenLastCalledWith(`/captures/${C1}/restore`, { expectedVersion: 2 });
    await waitFor(() => expect(screen.queryByRole('button', { name: en.inbox.undo })).toBeNull());
    expect(document.querySelector('[data-capture-announce]')?.textContent).toBe(en.inbox.restored);
  });

  it('edits the text with expectedVersion', async () => {
    const user = userEvent.setup();
    http.patch.mockResolvedValue(capture({ text: 'Call the bank today', version: 2 }));
    renderUi(<InboxView />);
    await user.click(await screen.findByRole('button', { name: en.inbox.edit }));
    const box = screen.getByRole('textbox', { name: en.inbox.editLabel });
    await user.clear(box);
    await user.type(box, 'Call the bank today');
    await user.click(screen.getByRole('button', { name: en.inbox.save }));
    expect(http.patch).toHaveBeenCalledWith(`/captures/${C1}`, {
      text: 'Call the bank today',
      expectedVersion: 1,
    });
  });

  it('shows the empty state, and Persian text with dir="auto" in fa', async () => {
    inbox = { data: [], page: { nextCursor: null, hasMore: false, limit: 50 }, inboxCount: 0 };
    renderUi(<InboxView />);
    expect(await screen.findByText(en.inbox.emptyTitle)).toBeTruthy();
    cleanup();
    inbox = {
      data: [capture({ text: 'خرید نان' })],
      page: { nextCursor: null, hasMore: false, limit: 50 },
      inboxCount: 1,
    };
    renderUi(<InboxView />, 'fa');
    const text = await screen.findByText('خرید نان');
    expect(text.getAttribute('dir')).toBe('auto');
    expect(screen.getByText('۱ یادداشت در انتظار')).toBeTruthy();
    expect(screen.getByRole('button', { name: messages.fa.inbox.makeTask })).toBeTruthy();
  });
});
