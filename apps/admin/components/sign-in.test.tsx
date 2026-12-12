// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { AdminSession, MfaStatus } from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { ConsoleShell } from './console-shell';
import { SessionProvider } from './session-provider';
import { SignIn } from './sign-in';

// P10-06: sign-in → second factor → console, and the permission-gated navigation.

const nav = vi.hoisted(() => ({ replace: vi.fn(), pathname: '/' }));
vi.mock('@/lib/i18n/navigation', () => ({
  useRouter: () => ({ push: nav.replace, replace: nav.replace }),
  usePathname: () => nav.pathname,
  Link: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => (
    <a href={`/en${href}`} {...props}>
      {children}
    </a>
  ),
}));

const http = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
  remember: vi.fn(),
}));
vi.mock('@/lib/api/admin-api', () => ({
  adminApi: http,
  setUnauthenticatedListener: vi.fn(),
}));

const mfaStatus: MfaStatus = {
  totp: { enrolled: true, pending: false },
  passkeys: { count: 0, available: false },
  recoveryCodesRemaining: 10,
  enrolmentRequired: false,
};

function session(permissions: string[], role = 'owner'): AdminSession {
  return {
    admin: { id: 'a1', email: 'owner@example.com', role },
    permissions,
    stepUpExpiresAt: null,
    mfaVerified: true,
    expiresAt: '2026-12-12T08:00:00.000Z',
    idleExpiresAt: '2026-12-12T00:15:00.000Z',
    csrfToken: 't',
  };
}

const unauthenticated = () => new ApiError('UNAUTHENTICATED', 'x', 401);

function renderWith(ui: React.ReactNode, locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <SessionProvider>{ui}</SessionProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  nav.replace.mockReset();
  nav.pathname = '/';
  for (const fn of Object.values(http)) fn.mockReset();
});
afterEach(cleanup);

describe('<SignIn>', () => {
  it('signs in with a password, then a TOTP code, and opens the console', async () => {
    let signedIn = false;
    http.get.mockImplementation(async (path: string) => {
      if (path === '/admin/auth/session') {
        if (!signedIn) throw unauthenticated();
        return session(['admins.read', 'audit.read']);
      }
      if (path === '/admin/mfa') return mfaStatus;
      throw new Error(path);
    });
    http.post.mockImplementation(async (path: string) => {
      if (path === '/admin/auth/login')
        return { mfaRequired: true, csrfToken: 'c', expiresAt: 'x' };
      if (path === '/admin/mfa/verify') {
        signedIn = true;
        return { mfaVerified: true, csrfToken: 'd', expiresAt: 'x' };
      }
      throw new Error(path);
    });
    const user = userEvent.setup();
    renderWith(<SignIn />);

    await user.type(screen.getByLabelText('Email'), 'owner@example.com');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(http.post).toHaveBeenCalledWith('/admin/auth/login', {
      email: 'owner@example.com',
      password: 'correct horse battery',
    });

    await user.type(await screen.findByLabelText('6-digit code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    expect(http.post).toHaveBeenCalledWith('/admin/mfa/verify', { method: 'totp', code: '123456' });
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/'));
  });

  it('shows the localized error for wrong credentials and stays on the first step', async () => {
    http.get.mockRejectedValue(unauthenticated());
    http.post.mockRejectedValue(new ApiError('INVALID_CREDENTIALS', 'x', 401));
    const user = userEvent.setup();
    renderWith(<SignIn />);
    await user.type(screen.getByLabelText('Email'), 'owner@example.com');
    await user.type(screen.getByLabelText('Password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Wrong email or password.');
  });

  it('offers recovery codes and sends them as recovery_code', async () => {
    http.get.mockImplementation(async (path: string) => {
      if (path === '/admin/auth/session') throw unauthenticated();
      return mfaStatus;
    });
    http.post.mockResolvedValueOnce({ mfaRequired: true, csrfToken: 'c', expiresAt: 'x' });
    http.post.mockRejectedValueOnce(new ApiError('ADMIN_MFA_INVALID_CODE', 'x', 401));
    const user = userEvent.setup();
    renderWith(<SignIn />, 'fa');
    await user.type(screen.getByLabelText('ایمیل'), 'owner@example.com');
    await user.type(screen.getByLabelText('رمز عبور'), 'secret-pass');
    await user.click(screen.getByRole('button', { name: 'ادامه' }));
    await user.click(await screen.findByLabelText('کد بازیابی', { selector: 'input[type=radio]' }));
    await user.type(
      screen.getByLabelText('کد بازیابی', { selector: 'input#admin-code' }),
      'abcd-efgh',
    );
    await user.click(screen.getByRole('button', { name: 'تأیید' }));
    expect(http.post).toHaveBeenLastCalledWith('/admin/mfa/verify', {
      method: 'recovery_code',
      code: 'abcd-efgh',
    });
    expect((await screen.findByRole('alert')).textContent).toContain('این کد پذیرفته نشد.');
  });
});

describe('<ConsoleShell>', () => {
  it('lists only the sections the role may open', async () => {
    http.get.mockResolvedValue(session(['dashboard.read'], 'read_only_analyst'));
    renderWith(<ConsoleShell>content</ConsoleShell>);
    const navigation = await screen.findByRole('navigation', { name: 'Admin sections' });
    const links = [...navigation.querySelectorAll('a')].map((a) => a.textContent);
    expect(links).toEqual(['Overview', 'My security']);
    expect(screen.getByText(/Read-Only Analyst/)).toBeTruthy();
  });

  it('shows "no access" instead of a page the role cannot open', async () => {
    nav.pathname = '/audit';
    http.get.mockResolvedValue(session(['dashboard.read'], 'read_only_analyst'));
    renderWith(<ConsoleShell>secret content</ConsoleShell>);
    expect(await screen.findByText("Your role doesn't open this page.")).toBeTruthy();
    expect(screen.queryByText('secret content')).toBeNull();
  });

  it('sends a signed-out visitor to sign-in', async () => {
    http.get.mockRejectedValue(unauthenticated());
    renderWith(<ConsoleShell>content</ConsoleShell>);
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/sign-in'));
    expect(screen.queryByText('content')).toBeNull();
  });
});
