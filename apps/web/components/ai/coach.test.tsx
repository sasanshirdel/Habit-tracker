// @vitest-environment jsdom
import type { AiMessageExchange, AiSettings, AiToolAction } from '@habit/shared-types';
import { Toaster, UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { CoachView } from './coach-view';

// Backlog P7-05 (ADR-0065): the coach screen — availability and consent states, sending with
// Enter (never during IME composition), the answer, tool-action cards (confirm once, outcome and
// link, reject, expired) and the friendly error states.

const nav = vi.hoisted(() => ({ replace: vi.fn(), query: '' }));
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: nav.replace, replace: nav.replace }),
  usePathname: () => '/coach',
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

const C1 = '00000000-0000-4000-8000-0000000000c1';
const settings = (over: Partial<AiSettings> = {}): AiSettings => ({
  enabled: true,
  consentedAt: '2030-01-01T00:00:00Z',
  sources: {
    habits: true,
    tasksGoals: true,
    focus: true,
    insights: true,
    mood: false,
    journal: false,
  },
  conversationCount: 0,
  available: true,
  ...over,
});
const summary = {
  id: C1,
  title: null,
  locale: 'en' as const,
  messageCount: 2,
  archived: false,
  createdAt: '2030-01-07T10:00:00Z',
  updatedAt: '2030-01-07T10:00:00Z',
};
const proposal = (over: Partial<AiToolAction> = {}): AiToolAction => ({
  id: 'act-1',
  conversationId: C1,
  messageId: 'm2',
  tool: 'create_task',
  risk: 'write',
  status: 'proposed',
  input: { title: 'Buy milk' },
  preview: { en: 'Create the task “Buy milk”', fa: 'ساخت کار «Buy milk»' },
  result: null,
  errorCode: null,
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  decidedAt: null,
  executedAt: null,
  createdAt: new Date().toISOString(),
  ...over,
});
const exchange = (actions: AiToolAction[] = []): AiMessageExchange => ({
  conversation: summary,
  userMessage: {
    id: 'm1',
    role: 'user',
    content: 'create task: Buy milk',
    promptKey: null,
    promptVersion: null,
    createdAt: '2030-01-07T10:00:00Z',
  },
  assistantMessage: {
    id: 'm2',
    role: 'assistant',
    content: 'I prepared **1** step for you to review.',
    promptKey: 'coach.system.en',
    promptVersion: 1,
    createdAt: '2030-01-07T10:00:01Z',
  },
  toolActions: actions,
  refusedToolCalls: [],
});

let current: AiSettings;
beforeEach(() => {
  current = settings();
  nav.query = '';
  for (const fn of Object.values(http)) fn.mockReset();
  http.get.mockImplementation(baseGet);
});
afterEach(cleanup);

async function baseGet(path: string): Promise<unknown> {
  {
    if (path === '/ai/settings') return current;
    if (path === '/ai/usage') {
      const period = {
        start: '2030-01-07',
        end: '2030-01-07',
        resetsAt: '2030-01-08T00:00:00Z',
        requests: { used: 3, limit: 40 },
        tokens: { used: 100, limit: 1000 },
      };
      return {
        enabled: true,
        timeZone: 'UTC',
        calendar: 'gregorian',
        today: period,
        month: period,
      };
    }
    if (path === '/ai/conversations') return { items: [] };
    if (path.startsWith('/ai/conversations/')) return { ...summary, messages: [] };
    if (path.startsWith('/ai/tool-actions')) return { items: [] };
    if (path.startsWith('/profile')) return { timezone: 'UTC', calendar: 'gregorian' };
    throw new Error(`unexpected GET ${path}`);
  }
}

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
          <CoachView />
          <Toaster label="n" regionLabel="Notifications" closeLabel="Close" />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

const en = messages.en.coach;

describe('coach availability', () => {
  it('says the coach is not available with the `none` provider', async () => {
    current = settings({ available: false, enabled: false });
    renderView();
    expect(await screen.findByText(en.notAvailable.title)).toBeTruthy();
    expect(document.querySelector('[data-coach-composer]')).toBeNull();
  });

  it('links to Settings → AI coach until the user opts in', async () => {
    current = settings({ enabled: false });
    renderView();
    const link = await screen.findByRole('link', { name: en.consentNeeded.action });
    expect(link.getAttribute('href')).toBe('/en/settings/ai');
    expect(document.querySelector('[data-coach-composer]')).toBeNull();
  });
});

describe('sending', () => {
  it('Enter sends (creating the conversation), Shift+Enter and IME composition do not', async () => {
    http.post.mockImplementation(async (path: string) => {
      if (path === '/ai/conversations') return summary;
      if (path.endsWith('/messages')) return exchange();
      throw new Error(`unexpected POST ${path}`);
    });
    renderView();
    const box = await screen.findByRole('textbox', { name: en.composer.label });
    await userEvent.type(box, 'Hello');
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    expect(http.post).not.toHaveBeenCalled();

    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(2));
    expect(http.post).toHaveBeenNthCalledWith(1, '/ai/conversations', { locale: 'en' });
    expect(http.post.mock.calls[1]![0]).toBe(`/ai/conversations/${C1}/messages`);
    expect(http.post.mock.calls[1]![1]).toMatchObject({ content: 'Hello' });
    // The answer, with markdown-lite bold as <strong>, and the draft cleared, focus kept.
    const answer = await screen.findByText('1', { selector: 'strong' });
    expect(answer).toBeTruthy();
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(''));
    expect(document.activeElement).toBe(box);
    expect(nav.replace).toHaveBeenCalledWith(`/coach?c=${C1}`);
  });

  it.each([
    [
      new ApiError('AI_QUOTA_EXCEEDED', 'x', {
        status: 429,
        details: { resetsAt: '2030-01-08T00:00:00Z' },
      }),
      'quota',
      /resets/,
    ],
    [
      new ApiError('AI_RATE_LIMITED', 'x', { status: 429, details: { retryAfterSeconds: 30 } }),
      'rate',
      /30 seconds/,
    ],
    [new ApiError('AI_BUDGET_EXHAUSTED', 'x', { status: 503 }), 'budget', /paused/],
    [new ApiError('AI_UNAVAILABLE', 'x', { status: 503 }), 'unavailable', /unavailable/],
    [new ApiError('AI_DISABLED', 'x', { status: 403 }), 'disabled', /is off/],
    [
      new ApiError('CONFLICT', 'x', { status: 409, details: { reason: 'message_limit' } }),
      'messageCap',
      /full/,
    ],
  ])('shows a friendly message for %s and keeps the draft', async (error, kind, text) => {
    nav.query = `c=${C1}`;
    http.post.mockRejectedValue(error);
    renderView();
    const box = await screen.findByRole('textbox', { name: en.composer.label });
    await userEvent.type(box, 'Hi');
    fireEvent.keyDown(box, { key: 'Enter' });
    const alert = await waitFor(() => {
      const el = document.querySelector(`[data-coach-error="${kind}"]`);
      if (!el) throw new Error('no error');
      return el;
    });
    expect(alert.textContent).toMatch(text);
    expect((box as HTMLTextAreaElement).value).toBe('Hi');
  });
});

describe('tool action cards', () => {
  it('confirms once on a double click, then shows the outcome with a link', async () => {
    nav.query = `c=${C1}`;
    let stored = [proposal()];
    http.get.mockImplementation(async (path: string) => {
      if (path === '/ai/settings') return current;
      if (path === `/ai/conversations/${C1}`) {
        const ex = exchange();
        return { ...summary, messages: [ex.userMessage, ex.assistantMessage] };
      }
      if (path.startsWith('/ai/tool-actions')) return { items: stored };
      if (path === '/ai/conversations') return { items: [summary] };
      return baseGet(path);
    });
    let resolve!: (a: AiToolAction) => void;
    http.post.mockImplementation(
      () =>
        new Promise<AiToolAction>((r) => {
          resolve = r;
        }),
    );
    renderView();
    const confirm = await screen.findByRole('button', { name: en.tool.confirm });
    expect(screen.getByText('Create the task “Buy milk”')).toBeTruthy();
    expect(document.querySelector('[data-tool-state]')!.textContent).toMatch(/Expires in 1[45]/);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    fireEvent.click(confirm);
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(http.post).toHaveBeenCalledWith('/ai/tool-actions/act-1/confirm', {});
    const executed = proposal({ status: 'executed', result: { type: 'task', id: 't1' } });
    stored = [executed];
    resolve(executed);
    const open = await screen.findByRole('link', { name: en.tool.open.task });
    expect(open.getAttribute('href')).toBe('/en/tasks');
    expect(document.querySelector('[data-tool-status="executed"]')).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.tool.confirm })).toBeNull();
  });

  it('shows rejected, expired and could-not-be-done outcomes without buttons (Persian)', async () => {
    nav.query = `c=${C1}`;
    http.get.mockImplementation(async (path: string) => {
      if (path === '/ai/settings') return current;
      if (path === `/ai/conversations/${C1}`) {
        const ex = exchange();
        return { ...summary, messages: [ex.userMessage, ex.assistantMessage] };
      }
      if (path.startsWith('/ai/tool-actions')) {
        return {
          items: [
            proposal({ id: 'r', status: 'rejected' }),
            proposal({ id: 'e', expiresAt: new Date(Date.now() - 1000).toISOString() }),
            proposal({ id: 'f', status: 'failed', errorCode: 'not_found' }),
          ],
        };
      }
      if (path === '/ai/conversations') return { items: [summary] };
      return baseGet(path);
    });
    renderView('fa');
    const fa = messages.fa.coach;
    await waitFor(() => expect(document.querySelectorAll('[data-tool-action]')).toHaveLength(3));
    expect(document.querySelector('[data-tool-action="r"]')!.textContent).toContain(
      fa.tool.status.rejected,
    );
    expect(document.querySelector('[data-tool-action="e"]')!.getAttribute('data-tool-status')).toBe(
      'expired',
    );
    expect(document.querySelector('[data-tool-action="f"]')!.textContent).toContain(
      fa.tool.status.failed,
    );
    expect(document.querySelector('[data-tool-action="e"]')!.textContent).toContain('ساخت کار');
    expect(screen.queryByRole('button', { name: fa.tool.confirm })).toBeNull();
  });
});
