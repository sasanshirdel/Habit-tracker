// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import {
  SECURITY_EVENT_TYPES,
  type AuditChainStatus,
  type SecurityEvents,
  type SecurityEventType,
  type SecurityOverview as Overview,
} from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { AuditChainCheck, SecurityEventsList, SecurityOverview } from './security-monitoring';

// P10-13 part 1 (ADR-0099): the Security monitoring page shows threshold flags and counts per type,
// verifies the audit hash chain on demand and lists recent events with filters (identifiers only).

const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api/admin-api', () => ({ adminApi: http, setUnauthenticatedListener: vi.fn() }));

const zero = () =>
  Object.fromEntries(SECURITY_EVENT_TYPES.map((t) => [t, 0])) as Record<SecurityEventType, number>;

const overview: Overview = {
  generatedAt: '2026-12-14T12:00:00.000Z',
  retentionDays: 90,
  counts: {
    last15m: { ...zero(), admin_sign_in_failed: 12, admin_lockout: 1 },
    last24h: { ...zero(), admin_sign_in_failed: 14, admin_lockout: 1, rate_limited: 33 },
    last7d: { ...zero(), admin_sign_in_failed: 20, admin_lockout: 2, rate_limited: 412 },
  },
  flags: [
    { type: 'admin_sign_in_failed', count: 12, threshold: 10, windowMinutes: 15 },
    { type: 'admin_lockout', count: 1, threshold: 1, windowMinutes: 15 },
  ],
  signalDelaySeconds: 60,
};

const events: SecurityEvents = {
  hours: 24,
  retentionDays: 90,
  items: [
    {
      source: 'admin',
      id: 'a1',
      type: 'admin_sign_in_failed',
      occurredAt: '2026-12-14T11:59:00.000Z',
      count: 1,
      ipPrefix: '203.0.113.0/24',
      auditEventId: 'a1',
      auditSeq: '4711',
      actorAdminId: null,
      targetAdminId: null,
      reason: 'invalid_credentials',
      purpose: null,
    },
    {
      source: 'customer',
      id: 'c1',
      type: 'rate_limited',
      occurredAt: '2026-12-14T11:58:00.000Z',
      firstSeenAt: '2026-12-14T11:57:10.000Z',
      count: 33,
      ipPrefix: '2001:db8:1::/48',
      detail: 'auth',
    },
  ],
};

const chain: AuditChainStatus = {
  verifiedAt: '2026-12-14T12:00:00.000Z',
  intact: true,
  firstBrokenSeq: null,
  records: 4712,
  headSeq: '4712',
  headHash: 'ab'.repeat(32),
};

function wrap(node: React.ReactNode, locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>{node}</UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  http.get.mockImplementation((path: string) => {
    if (path === '/admin/security/overview') return Promise.resolve(overview);
    if (path.startsWith('/admin/security/events')) return Promise.resolve(events);
    if (path === '/admin/security/audit-chain') return Promise.resolve(chain);
    return Promise.reject(new Error(`unexpected ${path}`));
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SecurityOverview', () => {
  it('shows the raised flags and the counts per type and period', async () => {
    wrap(<SecurityOverview />);
    expect(await screen.findByText('Thresholds reached in the last 15 minutes')).toBeTruthy();
    expect(screen.getByText('Failed admin sign-ins: 12 (threshold 10 in 15 minutes)')).toBeTruthy();
    const row = screen.getByRole('row', { name: /Rate-limit refusals/ });
    expect(row.textContent).toContain('33');
    expect(row.textContent).toContain('412');
    expect(screen.getAllByRole('row')).toHaveLength(SECURITY_EVENT_TYPES.length + 1);
  });

  it('says when no threshold is reached', async () => {
    http.get.mockResolvedValue({ ...overview, flags: [] });
    wrap(<SecurityOverview />);
    expect(await screen.findByText('No thresholds reached in the last 15 minutes.')).toBeTruthy();
  });

  it('shows the localized error when the read is refused', async () => {
    http.get.mockRejectedValue(new ApiError('ADMIN_PERMISSION_DENIED', 'no', 403));
    wrap(<SecurityOverview />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('renders in Persian', async () => {
    wrap(<SecurityOverview />, 'fa');
    expect(await screen.findByText('پایش امنیتی')).toBeTruthy();
    expect(await screen.findByText('آستانه‌های رسیده در ۱۵ دقیقهٔ گذشته')).toBeTruthy();
  });
});

describe('AuditChainCheck', () => {
  it('verifies only when asked and shows the head record', async () => {
    wrap(<AuditChainCheck />);
    expect(http.get).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Verify now' }));
    expect(http.get).toHaveBeenCalledWith('/admin/security/audit-chain');
    expect(await screen.findByText('The chain is intact (4,712 records).')).toBeTruthy();
    expect(screen.getByText('ab'.repeat(32))).toBeTruthy();
  });

  it('reports a broken chain', async () => {
    http.get.mockResolvedValue({ ...chain, intact: false, firstBrokenSeq: '17' });
    wrap(<AuditChainCheck />);
    await userEvent.click(screen.getByRole('button', { name: 'Verify now' }));
    expect(await screen.findByText(/The chain is broken at record 17/)).toBeTruthy();
  });
});

describe('SecurityEventsList', () => {
  it('lists admin events with their audit record and customer signals with their count', async () => {
    wrap(<SecurityEventsList />);
    expect(await screen.findByText('Audit record #4711', { exact: false })).toBeTruthy();
    expect(screen.getByText(/Reason: invalid_credentials/)).toBeTruthy();
    expect(screen.getByText(/Network 2001:db8:1::\/48 · Limit: auth/)).toBeTruthy();
    expect(screen.getByText('33 times')).toBeTruthy();
    expect(http.get).toHaveBeenCalledWith('/admin/security/events?hours=24&limit=50');
  });

  it('filters by source, type and period, and shows the empty state', async () => {
    wrap(<SecurityEventsList />);
    await screen.findByText('33 times');
    http.get.mockResolvedValue({ ...events, items: [] });
    await userEvent.selectOptions(screen.getByLabelText('Source'), 'customer');
    await userEvent.selectOptions(screen.getByLabelText('Event'), 'rate_limited');
    await userEvent.selectOptions(screen.getByLabelText('Period'), '2160');
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith(
        '/admin/security/events?hours=2160&limit=50&source=customer&type=rate_limited',
      ),
    );
    expect(await screen.findByText('No security events')).toBeTruthy();
  });

  it('renders in Persian', async () => {
    wrap(<SecurityEventsList />, 'fa');
    expect(await screen.findByText('رویدادهای اخیر')).toBeTruthy();
  });
});
