import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { validateEnv, validateWorkerEnv } from '../../config/env.js';
import type { PrismaService } from '../../database/index.js';
import { Mailer, MemoryMailTransport, PermanentMailError } from '../../mail/index.js';
import { EMAIL_NOTIFICATION_LIMITS, EmailChannelAdapter } from './email-channel.adapter.js';
import {
  UNSUBSCRIBE_TOKEN_TTL_DAYS,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
} from './email-unsubscribe-token.js';
import { RetryableChannelError, type NotificationMessage } from './notification-channels.js';
import {
  NOTIFICATION_CATEGORY_NAMES,
  NOTIFICATION_EMAIL_STRINGS,
  NOTIFICATION_EMAIL_TEMPLATE,
  renderNotificationEmail,
} from './notification-email.js';
import { PUSH_TEMPLATES } from './push-payload.js';

// Unit tests of notification emails (backlog P8-06, ADR-0072): templates in both languages,
// escaping, the unsubscribe token, the channel adapter's outcomes and limit, and the settings.

const SECRET = 'unit-test-secret-0123456789-abcdefghijklmnop';
const USER = '0192f3a0-0000-7000-8000-00000000aaaa';
const NOW = new Date('Fri 2026-12-04 11:30 AM (UTC+03:30)');
const MESSAGE: NotificationMessage = {
  id: '0192f3a0-0000-7000-8000-000000000001',
  userId: USER,
  category: 'reports',
  type: 'review.weekly_ready',
  titleKey: 'reviewWeeklyReady.title',
  bodyKey: 'reviewWeeklyReady.body',
  params: {},
  link: '/reviews',
};
const CTX = {
  to: 'person@example.com',
  webAppUrl: 'https://app.example',
  apiPublicUrl: 'https://api.example',
  unsubscribeToken: 'cGF5bG9hZA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};

describe('notification email templates (P8-06)', () => {
  it.each(['en', 'fa'] as const)('renders the %s email (snapshot)', (locale) => {
    const email = renderNotificationEmail(MESSAGE, { ...CTX, locale });
    expect(email.template).toBe(NOTIFICATION_EMAIL_TEMPLATE);
    expect(email.locale).toBe(locale);
    expect({ subject: email.subject, headers: email.headers, text: email.text }).toMatchSnapshot();
    expect(email.html).toMatchSnapshot();
  });

  it('sets lang/dir, inline CSS only, no remote images, scripts or tracking pixels', () => {
    for (const locale of ['en', 'fa'] as const) {
      const { html } = renderNotificationEmail(MESSAGE, { ...CTX, locale });
      expect(html).toContain(`<html lang="${locale}" dir="${locale === 'fa' ? 'rtl' : 'ltr'}">`);
      expect(html).not.toMatch(/<img|<script|<link|<style|url\(|src=/i);
      for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
        expect(href!.startsWith('https://app.example/')).toBe(true);
      }
    }
  });

  it('escapes every parameter and collapses line breaks in the subject; never shows a raw key', () => {
    PUSH_TEMPLATES.en['test.title'] = 'Hello {name}';
    PUSH_TEMPLATES.en['test.body'] = 'Body {name}';
    try {
      const evil = '<img src=x onerror=alert(1)>"&\'\r\nBcc: x@y.example';
      const email = renderNotificationEmail(
        { ...MESSAGE, titleKey: 'test.title', bodyKey: 'test.body', params: { name: evil } },
        { ...CTX, locale: 'en' },
      );
      expect(email.html).not.toContain('<img');
      expect(email.html).toContain('&lt;img src=x onerror=alert(1)&gt;&quot;&amp;&#39;');
      expect(email.subject).not.toMatch(/[\r\n]/);
      expect(email.subject.startsWith('Hello <img')).toBe(true);
      // Plain text is not HTML: the parameter is kept verbatim there.
      expect(email.text).toContain('Body <img src=x');
    } finally {
      delete PUSH_TEMPLATES.en['test.title'];
      delete PUSH_TEMPLATES.en['test.body'];
    }
    const unknown = renderNotificationEmail(
      { ...MESSAGE, titleKey: 'unknown.key', bodyKey: 'unknown.body' },
      { ...CTX, locale: 'en' },
    );
    expect(unknown.subject).toBe('Notification');
    expect(unknown.html).not.toContain('unknown.');
  });

  it('the email strings and category names equal the web app’s messages (en and fa)', () => {
    for (const locale of ['en', 'fa'] as const) {
      const file = join(import.meta.dirname, '../../../../web/lib/i18n/messages', `${locale}.json`);
      const messages = JSON.parse(readFileSync(file, 'utf8')) as {
        notifications: { email: Record<string, string>; categories: Record<string, string> };
      };
      expect(NOTIFICATION_EMAIL_STRINGS[locale]).toEqual(messages.notifications.email);
      expect(NOTIFICATION_CATEGORY_NAMES[locale]).toEqual(messages.notifications.categories);
    }
  });

  it('carries RFC 8058 one-click headers and footer links (unsubscribe, manage)', () => {
    const email = renderNotificationEmail(MESSAGE, { ...CTX, locale: 'fa' });
    expect(email.headers).toEqual({
      'List-Unsubscribe': `<https://api.example/api/v1/notifications/unsubscribe?token=${CTX.unsubscribeToken}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(email.html).toContain(
      `href="https://app.example/fa/auth/unsubscribe#token=${CTX.unsubscribeToken}"`,
    );
    expect(email.html).toContain('href="https://app.example/fa/settings/notifications"');
    expect(email.html).toContain('href="https://app.example/fa/reviews"');
    expect(email.text).toContain(NOTIFICATION_EMAIL_STRINGS.fa.unsubscribe);
  });
});

describe('unsubscribe tokens (P8-06)', () => {
  const claim = { userId: USER, category: 'reports' as const };

  it('round-trips the user and category; URL-safe', () => {
    const token = signUnsubscribeToken(SECRET, claim, NOW);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(verifyUnsubscribeToken(SECRET, token, NOW)).toEqual(claim);
  });

  it('expires after the TTL', () => {
    const token = signUnsubscribeToken(SECRET, claim, NOW);
    const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
    expect(verifyUnsubscribeToken(SECRET, token, later(UNSUBSCRIBE_TOKEN_TTL_DAYS - 1))).toEqual(
      claim,
    );
    expect(verifyUnsubscribeToken(SECRET, token, later(UNSUBSCRIBE_TOKEN_TTL_DAYS))).toBeNull();
  });

  it('refuses a tampered payload or signature, another secret (rotation) and junk', () => {
    const token = signUnsubscribeToken(SECRET, claim, NOW);
    const [payload, sig] = token.split('.') as [string, string];
    const other = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), c: 'habits' }),
    ).toString('base64url');
    expect(verifyUnsubscribeToken(SECRET, `${other}.${sig}`, NOW)).toBeNull();
    const flipped = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    expect(verifyUnsubscribeToken(SECRET, `${payload}.${flipped}`, NOW)).toBeNull();
    expect(verifyUnsubscribeToken(`${SECRET}-rotated`, token, NOW)).toBeNull();
    for (const junk of [undefined, 42, '', 'x', `${token}.x`, 'a'.repeat(600)]) {
      expect(verifyUnsubscribeToken(SECRET, junk, NOW)).toBeNull();
    }
  });

  it('refuses a validly signed token for another channel or an unknown category', async () => {
    const { createHmac } = await import('node:crypto');
    const forge = (body: object) => {
      const p = Buffer.from(JSON.stringify(body)).toString('base64url');
      const s = createHmac('sha256', SECRET)
        .update('habit.notifications.email-unsubscribe.v1:')
        .update(p)
        .digest('base64url');
      return `${p}.${s}`;
    };
    const e = Math.floor(NOW.getTime() / 1000) + 3600;
    expect(
      verifyUnsubscribeToken(SECRET, forge({ v: 1, u: USER, c: 'reports', ch: 'email', e }), NOW),
    ).toEqual(claim);
    expect(
      verifyUnsubscribeToken(SECRET, forge({ v: 1, u: USER, c: 'reports', ch: 'push', e }), NOW),
    ).toBeNull();
    expect(
      verifyUnsubscribeToken(SECRET, forge({ v: 1, u: USER, c: 'billing', ch: 'email', e }), NOW),
    ).toBeNull();
  });
});

describe('email channel adapter (P8-06)', () => {
  function setup(
    over: {
      verified?: boolean;
      deleted?: boolean;
      prefOn?: boolean;
      recent?: number;
      secret?: string;
      transport?: MemoryMailTransport;
      mailer?: boolean;
    } = {},
  ) {
    const transport = over.transport ?? new MemoryMailTransport();
    const config = {
      get: (key: string) =>
        ({
          EMAIL_NOTIFICATIONS_SECRET:
            over.secret === '' ? undefined : { reveal: () => over.secret ?? SECRET },
          WEB_APP_URL: 'https://app.example',
          API_PUBLIC_URL: 'https://api.example',
          MAIL_FROM: 'App <no-reply@app.example>',
        })[key],
    } as unknown as ConfigService<never, true>;
    const db = {
      user: {
        findUnique: vi.fn(() =>
          Promise.resolve({
            email: 'person@example.com',
            emailVerifiedAt: over.verified === false ? null : NOW,
            deletedAt: over.deleted ? NOW : null,
            preference: { locale: 'fa' },
          }),
        ),
      },
      notificationPreference: {
        findMany: vi.fn(() =>
          Promise.resolve([
            { category: 'reports', channel: 'email', enabled: over.prefOn ?? true },
          ]),
        ),
      },
      notificationDelivery: { count: vi.fn(() => Promise.resolve(over.recent ?? 0)) },
    };
    const mailer = over.mailer === false ? undefined : new Mailer(transport, config);
    const adapter = new EmailChannelAdapter(db as unknown as PrismaService, config, mailer);
    return { adapter, transport, db };
  }

  it('availability: needs the secret; in the worker a transport that hands mail on', () => {
    expect(setup().adapter.available).toBe(true);
    expect(setup({ secret: '' }).adapter.available).toBe(false);
    expect(setup({ mailer: false }).adapter.available).toBe(true); // API side: configured
    const log = { name: 'log', send: () => Promise.resolve() };
    expect(setup({ transport: log as unknown as MemoryMailTransport }).adapter.available).toBe(
      false,
    );
  });

  it('sends a verified user one email in the profile language with the headers', async () => {
    const { adapter, transport } = setup();
    await expect(adapter.send(MESSAGE, NOW)).resolves.toEqual({ status: 'delivered' });
    expect(transport.sent).toHaveLength(1);
    const sent = transport.sent[0]!;
    expect(sent).toMatchObject({ to: 'person@example.com', locale: 'fa' });
    expect(sent.subject).toBe('مرور هفتگی شما آماده است');
    const token = /token=([^>]+)>/.exec(sent.headers!['List-Unsubscribe']!)![1]!;
    expect(verifyUnsubscribeToken(SECRET, decodeURIComponent(token), NOW)).toEqual({
      userId: USER,
      category: 'reports',
    });
  });

  it.each([
    [{ verified: false }, 'email_unverified'],
    [{ deleted: true }, 'no_user'],
    [{ prefOn: false }, 'preference_off'],
    [{ recent: EMAIL_NOTIFICATION_LIMITS.maxPerHour }, 'rate_limited'],
  ])('skips %o → %s, sending nothing', async (over, reason) => {
    const { adapter, transport } = setup(over);
    await expect(adapter.send(MESSAGE, NOW)).resolves.toEqual({ status: 'skipped', reason });
    expect(transport.sent).toHaveLength(0);
  });

  it('just under the limit still sends', async () => {
    const { adapter } = setup({ recent: EMAIL_NOTIFICATION_LIMITS.maxPerHour - 1 });
    await expect(adapter.send(MESSAGE, NOW)).resolves.toEqual({ status: 'delivered' });
  });

  it('maps transport errors: temporary → retry, permanent → failed', async () => {
    const temporary = setup();
    temporary.transport.failNext = 1;
    await expect(temporary.adapter.send(MESSAGE, NOW)).rejects.toBeInstanceOf(
      RetryableChannelError,
    );
    const permanent = setup();
    permanent.transport.nextError = new PermanentMailError('bad recipient');
    await expect(permanent.adapter.send(MESSAGE, NOW)).resolves.toEqual({
      status: 'failed',
      reason: 'email_rejected',
    });
  });
});

describe('email notification settings (P8-06)', () => {
  const required = {
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
  };

  it('EMAIL_NOTIFICATIONS_SECRET is optional, ≥ 32 characters, wrapped (never printed)', () => {
    expect(validateEnv(required).EMAIL_NOTIFICATIONS_SECRET).toBeUndefined();
    expect(
      validateEnv({ ...required, EMAIL_NOTIFICATIONS_SECRET: '' }).EMAIL_NOTIFICATIONS_SECRET,
    ).toBeUndefined();
    expect(() => validateEnv({ ...required, EMAIL_NOTIFICATIONS_SECRET: 'short' })).toThrow(
      /EMAIL_NOTIFICATIONS_SECRET/,
    );
    const env = validateWorkerEnv({ ...required, EMAIL_NOTIFICATIONS_SECRET: SECRET });
    expect(env.EMAIL_NOTIFICATIONS_SECRET!.reveal()).toBe(SECRET);
    expect(JSON.stringify(env)).not.toContain(SECRET);
    expect(String(env.EMAIL_NOTIFICATIONS_SECRET)).toBe('[redacted]');
  });

  it('API_PUBLIC_URL: an https origin (http on loopback), defaulting to the local API', () => {
    expect(validateWorkerEnv(required).API_PUBLIC_URL).toBe('http://localhost:4000');
    expect(
      validateWorkerEnv({ ...required, API_PUBLIC_URL: 'https://api.example/' }).API_PUBLIC_URL,
    ).toBe('https://api.example');
    for (const bad of ['http://api.example', 'https://api.example/v1', 'ftp://api.example']) {
      expect(() => validateWorkerEnv({ ...required, API_PUBLIC_URL: bad })).toThrow(
        /API_PUBLIC_URL/,
      );
    }
  });
});
