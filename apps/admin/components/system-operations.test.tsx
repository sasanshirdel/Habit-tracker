// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/errors';
import type { FailedJob, SystemErrors, SystemQueues } from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { SystemErrorsView, SystemJobs } from './system-operations';

// P10-12 part 2 (ADR-0093): the System page shows queue counts and failed jobs (redacted reason,
// payload field names only) with a step-up retry, and the grouped server errors per period.

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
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

const queues: SystemQueues = {
  items: [
    {
      name: 'system',
      paused: false,
      counts: { waiting: 2, active: 1, delayed: 3, failed: 1, completed: 40 },
    },
    {
      name: 'email',
      paused: true,
      counts: { waiting: 0, active: 0, delayed: 0, failed: 0, completed: 5 },
    },
  ],
  retention: { failedDays: 7, completedHours: 24 },
};

const failedJob: FailedJob = {
  id: '17',
  name: 'notifications.deliver',
  attemptsMade: 3,
  maxAttempts: 3,
  createdAt: '2026-12-13T10:00:00.000Z',
  processedAt: '2026-12-13T10:00:01.000Z',
  failedAt: '2026-12-13T10:00:05.000Z',
  reason: 'delivery to [email] failed',
  payloadKeys: ['notificationId', 'userId'],
};

const errors: SystemErrors = {
  hours: 24,
  retentionDays: 30,
  total: 3,
  groups: [
    {
      method: 'GET',
      route: '/api/v1/habits/:id',
      status: 500,
      code: 'INTERNAL_ERROR',
      errorClass: 'TypeError',
      errorCode: null,
      count: 2,
      firstSeenAt: '2026-12-13T09:00:00.000Z',
      lastSeenAt: '2026-12-13T10:00:00.000Z',
    },
  ],
  recent: [
    {
      id: 'e1',
      occurredAt: '2026-12-13T10:00:00.000Z',
      requestId: 'req-0123456789',
      method: 'GET',
      route: '/api/v1/habits/:id',
      status: 500,
      code: 'INTERNAL_ERROR',
      errorClass: 'TypeError',
      errorCode: null,
    },
  ],
};

function wrap(node: React.ReactNode, locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>{node}</UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  stepUp.calls = 0;
  session.permissions = ['system.read', 'system.jobs.write'];
  http.get.mockImplementation((path: string) => {
    if (path === '/admin/system/jobs') return Promise.resolve(queues);
    if (path.startsWith('/admin/system/jobs/system/failed'))
      return Promise.resolve({ queue: 'system', items: [failedJob] });
    if (path.startsWith('/admin/system/jobs/email/failed'))
      return Promise.resolve({ queue: 'email', items: [] });
    if (path.startsWith('/admin/system/errors')) return Promise.resolve(errors);
    return Promise.reject(new Error(`unexpected ${path}`));
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SystemJobs', () => {
  it('shows each queue with its counts and the failed jobs of the first queue', async () => {
    wrap(<SystemJobs />);
    expect(await screen.findByText('Queue: system')).toBeTruthy();
    expect(screen.getByText('Queue: email')).toBeTruthy();
    expect(screen.getByText('Paused')).toBeTruthy();
    expect(screen.getByText('40')).toBeTruthy();
    expect(await screen.findByText('notifications.deliver')).toBeTruthy();
    expect(screen.getByText('delivery to [email] failed')).toBeTruthy();
    expect(screen.getByText('notificationId, userId')).toBeTruthy();
    expect(screen.getByText(/Attempts: 3 of 3/)).toBeTruthy();
    expect(screen.getByText(/kept for 7 days/)).toBeTruthy();
  });

  it('retries a failed job through step-up and reports the result', async () => {
    http.post.mockResolvedValue({ queue: 'system', id: '17', retried: true, state: 'waiting' });
    wrap(<SystemJobs />);
    await userEvent.click(await screen.findByRole('button', { name: 'Retry #17' }));
    expect(http.post).toHaveBeenCalledWith('/admin/system/jobs/system/failed/17/retry', {});
    expect(stepUp.calls).toBe(1);
    expect(await screen.findByText('Job 17 is queued again.')).toBeTruthy();
  });

  it('says so when the job was already retried (idempotent)', async () => {
    http.post.mockResolvedValue({ queue: 'system', id: '17', retried: false, state: 'active' });
    wrap(<SystemJobs />);
    await userEvent.click(await screen.findByRole('button', { name: 'Retry #17' }));
    expect(await screen.findByText(/was not failed any more \(active\)/)).toBeTruthy();
  });

  it('hides the retry button without system.jobs.write', async () => {
    session.permissions = ['system.read'];
    wrap(<SystemJobs />);
    expect(await screen.findByText('notifications.deliver')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry #17' })).toBeNull();
  });

  it('switches queue and shows the empty state', async () => {
    wrap(<SystemJobs />);
    await screen.findByText('notifications.deliver');
    await userEvent.selectOptions(screen.getByLabelText('Queue'), 'email');
    expect(await screen.findByText('No failed jobs')).toBeTruthy();
  });

  it('shows the localized error when the queues are unavailable', async () => {
    http.get.mockRejectedValue(new ApiError('QUEUE_UNAVAILABLE', 'down', 503));
    wrap(<SystemJobs />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('renders in Persian', async () => {
    wrap(<SystemJobs />, 'fa');
    expect(await screen.findByText('صف: system')).toBeTruthy();
  });
});

describe('SystemErrorsView', () => {
  it('shows grouped errors and the latest ones with request ids', async () => {
    wrap(<SystemErrorsView />);
    expect(await screen.findByText('3 errors in this period')).toBeTruthy();
    expect(screen.getAllByText(/GET \/api\/v1\/habits\/:id/).length).toBeGreaterThan(0);
    expect(screen.getByText('2 times')).toBeTruthy();
    expect(screen.getByText('Request req-0123456789')).toBeTruthy();
    expect(http.get).toHaveBeenCalledWith('/admin/system/errors?hours=24&limit=20');
  });

  it('reloads for another period and shows the empty state', async () => {
    wrap(<SystemErrorsView />);
    await screen.findByText('3 errors in this period');
    http.get.mockResolvedValue({ ...errors, hours: 1, total: 0, groups: [], recent: [] });
    await userEvent.selectOptions(screen.getByLabelText('Period'), '1');
    await waitFor(() =>
      expect(http.get).toHaveBeenCalledWith('/admin/system/errors?hours=1&limit=20'),
    );
    expect(await screen.findByText('No server errors')).toBeTruthy();
  });

  it('renders in Persian', async () => {
    wrap(<SystemErrorsView />, 'fa');
    expect(await screen.findByText('خطاهای سرور')).toBeTruthy();
  });
});
