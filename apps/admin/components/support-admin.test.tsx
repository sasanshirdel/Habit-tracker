// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupportTicket, SupportTicketSummary } from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { SupportAdmin } from './support-admin';

// P10-11 part 1 (ADR-0098): the Support page lists the queue (status filter, masked e-mail),
// opens a thread rendered as text, and with support.tickets.reply sends a reply / changes the
// status / assigns — each with a per-attempt request key. A read-only role changes nothing.

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api/admin-api', () => ({ adminApi: http, setUnauthenticatedListener: vi.fn() }));
const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('./session-provider', () => ({
  useSession: () => ({ session: { permissions: session.permissions } }),
}));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = '0b6f3c1e-5a0d-4c1e-9f4e-0d6b8a2c1e22';

const summary: SupportTicketSummary = {
  id: ID,
  category: 'billing',
  subject: 'Charged twice',
  status: 'open',
  userId: '0b6f3c1e-5a0d-4c1e-9f4e-0d6b8a2c1e33',
  email: 'j***@e***.com',
  emailMasked: true,
  assignedAdminId: null,
  assignedToMe: false,
  createdAt: '2027-01-20T10:00:00.000Z',
  lastMessageAt: '2027-01-20T11:00:00.000Z',
};

const ticket: SupportTicket = {
  ...summary,
  messages: [
    {
      id: 'm1',
      author: 'user',
      authorAdminId: null,
      mine: false,
      body: 'I paid twice.\n<b>not bold</b>',
      createdAt: '2027-01-20T10:00:00.000Z',
    },
  ],
};

function renderPage(locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <SupportAdmin />
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  session.permissions = ['support.tickets.read', 'support.tickets.reply'];
  http.get.mockImplementation((path: string) =>
    path === '/admin/support/tickets'
      ? Promise.resolve({ items: [summary], nextCursor: null })
      : Promise.resolve(ticket),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SupportAdmin', () => {
  it('loads the open queue with the masked e-mail and filters by status', async () => {
    renderPage();
    expect(await screen.findByText('Charged twice')).toBeTruthy();
    expect(screen.getByText('j***@e***.com')).toBeTruthy();
    expect(http.get).toHaveBeenCalledWith('/admin/support/tickets', { status: 'open' });
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Status'), 'pending');
    await waitFor(() =>
      expect(http.get).toHaveBeenLastCalledWith('/admin/support/tickets', { status: 'pending' }),
    );
    await user.selectOptions(screen.getByLabelText('Assigned'), 'me');
    await waitFor(() =>
      expect(http.get).toHaveBeenLastCalledWith('/admin/support/tickets', {
        status: 'pending',
        assigned: 'me',
      }),
    );
  });

  it('opens a thread as text (no markup) and sends a reply with a request key', async () => {
    http.post.mockResolvedValue({
      changed: true,
      ticket: {
        ...ticket,
        status: 'pending',
        messages: [
          ...ticket.messages,
          {
            id: 'm2',
            author: 'admin',
            authorAdminId: 'a1',
            mine: true,
            body: 'Refunded.',
            createdAt: '2027-01-20T12:00:00.000Z',
          },
        ],
      },
    });
    const { container } = renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Open' }));
    const thread = await screen.findByTestId('support-thread');
    expect(thread.textContent).toContain('<b>not bold</b>');
    expect(container.querySelector('b')).toBeNull();
    await user.type(screen.getByLabelText('Reply'), 'Refunded.');
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    const [path, body] = http.post.mock.calls[0]!;
    expect(path).toBe(`/admin/support/tickets/${ID}/reply`);
    expect(body).toMatchObject({ message: 'Refunded.', requestKey: expect.stringMatching(UUID) });
    expect(await screen.findByText('Refunded.')).toBeTruthy();
    expect(screen.getByText(/^You ·/)).toBeTruthy();
  });

  it('refuses markup before sending', async () => {
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Open' }));
    await user.type(screen.getByLabelText('Reply'), '<script>x</script>');
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    expect(await screen.findByText(/without HTML/)).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
  });

  it('assigns to me and changes the status', async () => {
    http.post.mockResolvedValue({ changed: true, ticket: { ...ticket, assignedToMe: true } });
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('button', { name: 'Assign to me' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenCalledWith(`/admin/support/tickets/${ID}/assign`, {
        to: 'me',
        requestKey: expect.stringMatching(UUID),
      }),
    );
    await user.selectOptions(screen.getByLabelText('Change status'), 'closed');
    await user.click(screen.getByRole('button', { name: 'Save status' }));
    await waitFor(() =>
      expect(http.post).toHaveBeenLastCalledWith(`/admin/support/tickets/${ID}/status`, {
        status: 'closed',
        requestKey: expect.stringMatching(UUID),
      }),
    );
  });

  it('is read-only without support.tickets.reply', async () => {
    session.permissions = ['support.tickets.read'];
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Open' }));
    expect(await screen.findByText(/can read tickets but not reply/)).toBeTruthy();
    expect(screen.queryByLabelText('Reply')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Assign to me' })).toBeNull();
  });

  it('renders in Persian (RTL) with the same structure', async () => {
    renderPage('fa');
    expect(await screen.findByRole('heading', { name: 'تیکت‌های پشتیبانی' })).toBeTruthy();
    expect(await screen.findByText('Charged twice')).toBeTruthy();
  });
});
