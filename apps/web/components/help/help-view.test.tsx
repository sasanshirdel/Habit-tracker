// @vitest-environment jsdom
import type { HelpContentItem, HelpContentResponse } from '@habit/shared-types';
import { UiProvider } from '@habit/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/lib/i18n/config';
import { formats } from '@/lib/i18n/formats';
import { messages } from '@/lib/i18n/messages';
import { HelpView } from './help-view';

// Backlog P10-10 part 1 (ADR-0097): the Help page loads the published content in the page's
// language from GET /help, shows guides then the FAQ, renders bodies as text nodes only
// (paragraphs, lists, bold — never HTML), and has an empty and an error state.

const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api/api', () => ({
  api: http,
  publicApi: { post: vi.fn() },
  csrfTokens: { remember: vi.fn(), get: vi.fn(), forget: vi.fn() },
}));

const item = (over: Partial<HelpContentItem>): HelpContentItem => ({
  kind: 'faq',
  slug: 'what-is-a-streak',
  title: 'What is a streak?',
  body: 'Days in a row.',
  version: 1,
  publishedAt: '2027-01-01T10:00:00.000Z',
  ...over,
});

let response: HelpContentResponse;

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
          <HelpView />
        </QueryClientProvider>
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  http.get.mockReset();
  response = {
    locale: 'en',
    items: [
      item({
        kind: 'help_article',
        slug: 'getting-started',
        title: 'Getting started',
        body: 'Create a habit with **one tap**.\n\n- Pick a name\n- Pick a schedule',
      }),
      item({ body: 'A run of done days.\nIt resets after a missed day.' }),
      item({ slug: 'tricky', title: 'Tricky text', body: 'Looks like <b>bold</b> but is text' }),
    ],
  };
  http.get.mockImplementation(async () => response);
});

afterEach(() => cleanup());

describe('HelpView', () => {
  it('asks for the page language and shows guides, then the FAQ', async () => {
    renderView();
    expect(await screen.findByRole('heading', { name: 'Guides' })).toBeTruthy();
    expect(http.get).toHaveBeenCalledWith(
      '/help',
      expect.objectContaining({ query: { locale: 'en' } }),
    );
    const guide = screen.getByRole('article', { name: 'Getting started' });
    expect(within(guide).getByText('one tap').tagName).toBe('STRONG');
    expect(
      within(guide)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Pick a name', 'Pick a schedule']);
    expect(screen.getByRole('heading', { name: 'Frequently asked questions' })).toBeTruthy();
  });

  it('folds FAQ answers under their question and keeps line breaks', async () => {
    const user = userEvent.setup();
    renderView();
    const question = await screen.findByText('What is a streak?');
    const details = question.closest('details')!;
    expect(details.open).toBe(false);
    await user.click(question);
    expect(details.open).toBe(true);
    expect(details.querySelectorAll('br')).toHaveLength(1);
  });

  it('never renders markup from content — it stays literal text', async () => {
    renderView();
    const question = await screen.findByText('Tricky text');
    const details = question.closest('details')!;
    expect(details.querySelector('b')).toBeNull();
    expect(details.textContent).toContain('Looks like <b>bold</b> but is text');
  });

  it('shows an empty state when nothing is published', async () => {
    response = { locale: 'en', items: [] };
    renderView();
    expect(await screen.findByText('No help articles yet')).toBeTruthy();
  });

  it('shows the error state with a retry when the request fails', async () => {
    http.get.mockRejectedValue(new Error('boom'));
    renderView();
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('asks for Persian content on the Persian page', async () => {
    response = {
      locale: 'fa',
      items: [item({ title: 'زنجیره چیست؟', body: 'روزهای **پیاپی**.' })],
    };
    renderView('fa');
    expect(await screen.findByRole('heading', { name: 'پرسش‌های متداول' })).toBeTruthy();
    expect(http.get).toHaveBeenCalledWith(
      '/help',
      expect.objectContaining({ query: { locale: 'fa' } }),
    );
    expect(screen.getByText('زنجیره چیست؟')).toBeTruthy();
  });
});
