// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { AdminUserDetail, AdminUserSummary } from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { UsersAdmin, directoryQuery } from './users-admin';

// P10-07 part 1 (ADR-0094): the Users page searches by exact id / e-mail only, shows account
// metadata (masked e-mail), and suspends / restores / signs out through a confirmation with a
// reason, a per-attempt request key and step-up; without `users.suspend` no action is offered.

const http = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api/admin-api', () => ({ adminApi: http, setUnauthenticatedListener: vi.fn() }));

const stepUp = vi.hoisted(() => ({ calls: 0 }));
const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('./step-up-provider', () => ({
  StepUpCancelled: class StepUpCancelled extends Error {},
  useStepUp:
    () =>
    <T,>(action: () => Promise<T>) => {
      stepUp.calls += 1;
      return action();
    },
}));
vi.mock('./session-provider', () => ({
  useSession: () => ({ session: { permissions: session.permissions } }),
}));

const USER = '0190f0e8-0000-7000-8000-0000000000aa';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const summary: AdminUserSummary = {
  id: USER,
  email: 's***@e***.com',
  emailMasked: true,
  emailVerified: true,
  status: 'active',
  createdAt: '2026-12-01T10:00:00.000Z',
  locale: 'fa',
  plan: null,
  lastActiveOn: '2026-12-12',
};
const detail: AdminUserDetail = { ...summary, suspendedAt: null, activeSessions: 2 };
const suspended: AdminUserDetail = {
  ...detail,
  status: 'suspended',
  suspendedAt: '2026-12-13T10:00:00.000Z',
  activeSessions: 0,
};

function renderPage(locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <UsersAdmin />
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  stepUp.calls = 0;
  session.permissions = ['users.read', 'users.suspend'];
  http.get.mockImplementation((path: string) =>
    Promise.resolve(path === '/admin/users' ? { items: [summary], nextCursor: null } : detail),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('directoryQuery', () => {
  it('accepts an exact id or a full e-mail, empty for the newest; refuses partial text', () => {
    expect(directoryQuery('')).toEqual({});
    expect(directoryQuery(` ${USER.toUpperCase()} `)).toEqual({ q: USER });
    expect(directoryQuery('someone@example.com')).toEqual({ q: 'someone@example.com' });
    expect(directoryQuery('someone')).toBeNull();
  });
});

describe('Users page', () => {
  it('lists accounts with masked e-mail and never content; searches by exact e-mail only', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText('s***@e***.com')).toBeTruthy();
    expect(screen.getByText(/Habits, check-ins, goals/)).toBeTruthy();
    expect(http.get).toHaveBeenCalledWith('/admin/users', {});

    await user.type(screen.getByLabelText('Account id or full e-mail (optional)'), 'someone');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.getByText(/Partial searches aren’t supported/)).toBeTruthy();

    await user.clear(screen.getByLabelText('Account id or full e-mail (optional)'));
    await user.type(
      screen.getByLabelText('Account id or full e-mail (optional)'),
      'someone@example.com',
    );
    await user.selectOptions(screen.getByLabelText('Status'), 'suspended');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith('/admin/users', {
        q: 'someone@example.com',
        status: 'suspended',
      }),
    );
  });

  it('suspends through a confirmation with a reason and step-up; a repeat says nothing changed', async () => {
    const user = userEvent.setup();
    http.post.mockResolvedValueOnce({ changed: true, user: suspended });
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Open' }));
    const panel = await screen.findByTestId('user-detail');
    expect(panel.textContent).toContain('The e-mail address is masked for your role.');
    expect(panel.textContent).toContain(USER);

    await user.click(screen.getByRole('button', { name: 'Suspend account' }));
    expect(screen.getByText('Suspend this account?')).toBeTruthy();
    // A reason is required before anything is sent.
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(screen.getByText('Enter a reason of 3 to 200 characters.')).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText('Reason (shown in the audit log)'), 'Abuse report #12');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    const [path, sent] = http.post.mock.calls[0] as [
      string,
      { reason: string; requestKey: string },
    ];
    expect(path).toBe(`/admin/users/${USER}/suspend`);
    expect(sent.reason).toBe('Abuse report #12');
    expect(sent.requestKey).toMatch(UUID);
    expect(stepUp.calls).toBe(1);
    expect(await screen.findByText('Done. The change is recorded in the audit log.')).toBeTruthy();
    // Now suspended: restore is offered, sign-out is disabled (no open sessions).
    expect(screen.getByRole('button', { name: 'Restore account' })).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Sign out everywhere' }) as HTMLButtonElement).disabled,
    ).toBe(true);

    http.post.mockResolvedValueOnce({ changed: false, user: detail });
    await user.click(screen.getByRole('button', { name: 'Restore account' }));
    await user.type(screen.getByLabelText('Reason (shown in the audit log)'), 'Appeal accepted');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(
      await screen.findByText('Nothing to change — the account was already in that state.'),
    ).toBeTruthy();
    expect(http.post.mock.calls[1]![0]).toBe(`/admin/users/${USER}/restore`);
  });

  it('shows an API refusal and offers no action without users.suspend', async () => {
    const user = userEvent.setup();
    session.permissions = ['users.read'];
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Open' }));
    await screen.findByTestId('user-detail');
    expect(screen.queryByRole('button', { name: 'Suspend account' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out everywhere' })).toBeNull();

    http.get.mockRejectedValueOnce(new ApiError('ADMIN_PERMISSION_DENIED', 'denied', 403));
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText(/role doesn't allow this/i)).toBeTruthy();
  });

  it('renders in Persian with the same structure', async () => {
    const user = userEvent.setup();
    renderPage('fa');
    expect(await screen.findByText('s***@e***.com')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'باز کردن' }));
    await screen.findByTestId('user-detail');
    expect(screen.getByRole('button', { name: 'تعلیق حساب' })).toBeTruthy();
    expect(screen.getByText('نشانی ایمیل برای نقش شما پوشانده شده است.')).toBeTruthy();
  });
});
