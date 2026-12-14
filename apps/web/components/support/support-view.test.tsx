// @vitest-environment jsdom
import type { SupportTicketSummary, SupportTicketView } from '@habit/shared-types';
import { UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { SupportView } from './support-view';

// Backlog P10-11 part 1 (ADR-0098): the Support page lists your tickets, opens a ticket with the
// shared plain-text rules and a request key, shows a thread as text (support replies as
// "Support", never a staff identity), replies, and refuses replies on a closed ticket.

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api/api', () => ({
  api: http,
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = '0b6f3c1e-5a0d-4c1e-9f4e-0d6b8a2c1e44';

const summary: SupportTicketSummary = {
  id: ID,
  category: 'bug',
  subject: 'Streak reset',
  status: 'pending',
  createdAt: '2027-01-20T10:00:00.000Z',
  lastMessageAt: '2027-01-20T11:00:00.000Z',
};

const ticket: SupportTicketView = {
  ...summary,
  messages: [
    {
      id: 'm1',
      author: 'user',
      body: 'It reset.\n<i>x</i>',
      createdAt: '2027-01-20T10:00:00.000Z',
    },
    { id: 'm2', author: 'support', body: 'We are on it.', createdAt: '2027-01-20T11:00:00.000Z' },
  ],
};

let list: SupportTicketSummary[];
let current: SupportTicketView;

function renderView(locale: Locale = 'en') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={messages[locale]}
      formats={formats}
      timeZone="UTC"
    >
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <QueryClientProvider client={queryClient}>
          <SupportView />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  list = [summary];
  current = ticket;
  http.get.mockImplementation((path: string) =>
    Promise.resolve(path === '/support/tickets' ? { items: list } : current),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SupportView', () => {
  it('shows an empty state without tickets', async () => {
    list = [];
    renderView();
    expect(await screen.findByText('No tickets yet')).toBeTruthy();
  });

  it('lists tickets and opens a thread as text with replies from Support', async () => {
    const { container } = renderView();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Streak reset/ }));
    const thread = await screen.findByTestId('support-thread');
    expect(thread.textContent).toContain('<i>x</i>');
    expect(container.querySelector('i')).toBeNull();
    expect(screen.getByText(/^Support ·/)).toBeTruthy();
    expect(thread.textContent).toContain('Support replied');
  });

  it('opens a ticket with a request key after the shared rules pass', async () => {
    list = [];
    http.post.mockResolvedValue({ ...ticket, status: 'open' });
    renderView();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'New ticket' }));
    await user.selectOptions(screen.getByLabelText('Topic'), 'billing');
    await user.type(screen.getByLabelText('Subject'), '<b>bad</b>');
    await user.type(screen.getByLabelText('Message'), 'Charged twice');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(/one-line subject/)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    await user.clear(screen.getByLabelText('Subject'));
    await user.type(screen.getByLabelText('Subject'), 'Double charge');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    expect(http.post.mock.calls[0]).toEqual([
      '/support/tickets',
      {
        category: 'billing',
        subject: 'Double charge',
        message: 'Charged twice',
        requestKey: expect.stringMatching(UUID),
      },
    ]);
  });

  it('replies with a request key', async () => {
    http.post.mockResolvedValue({ ...ticket, status: 'open' });
    renderView();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Streak reset/ }));
    await user.type(await screen.findByLabelText('Your reply'), 'Thanks');
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(`/support/tickets/${ID}/messages`, {
        message: 'Thanks',
        requestKey: expect.stringMatching(UUID),
      }),
    );
  });

  it('a closed ticket takes no reply', async () => {
    current = { ...ticket, status: 'closed' };
    renderView();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Streak reset/ }));
    expect(await screen.findByText(/This ticket is closed/)).toBeTruthy();
    expect(screen.queryByLabelText('Your reply')).toBeNull();
  });

  it('renders in Persian with the same structure', async () => {
    renderView('fa');
    expect(await screen.findByRole('heading', { name: 'تیکت‌های شما' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'تیکت جدید' })).toBeTruthy();
  });
});
