// @vitest-environment jsdom
import { UiProvider } from '@habit/ui';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentEntry, ContentEntrySummary, ContentVersion } from '@/lib/api/types';
import { messages } from '@/lib/i18n/messages';
import { ContentAdmin, draftOfForm, editorVersion, formOf } from './content-admin';

// P10-10 part 1 (ADR-0097): the Content page lists entries; the editor shows a side-by-side fa / en
// preview rendered as text nodes; with content.write a draft can be saved (request key per attempt);
// with content.publish the saved draft is published / rolled back / unpublished with a reason and a
// confirmation; a read-only role changes nothing. The API enforces all of it.

const http = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api/admin-api', () => ({ adminApi: http, setUnauthenticatedListener: vi.fn() }));
const session = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock('./session-provider', () => ({
  useSession: () => ({ session: { permissions: session.permissions } }),
}));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = '0b6f3c1e-5a0d-4c1e-9f4e-0d6b8a2c1e11';

const version = (
  n: number,
  status: ContentVersion['status'],
  body = 'Old text',
): ContentVersion => ({
  version: n,
  status,
  titleEn: `Title v${n}`,
  titleFa: `عنوان ${n}`,
  bodyEn: body,
  bodyFa: 'متن **مهم**\n\n- یک\n- دو',
  sortOrder: 1,
  createdAt: '2027-01-01T10:00:00.000Z',
  updatedAt: '2027-01-01T10:00:00.000Z',
  publishedAt: status === 'draft' ? null : '2027-01-01T10:00:00.000Z',
});

const summary: ContentEntrySummary = {
  id: ID,
  kind: 'faq',
  slug: 'what-is-a-streak',
  publishedVersion: 2,
  draftVersion: 3,
  titleEn: 'Title v2',
  titleFa: 'عنوان ۲',
  sortOrder: 1,
  updatedAt: '2027-01-01T10:00:00.000Z',
};

const entry: ContentEntry = {
  id: ID,
  kind: 'faq',
  slug: 'what-is-a-streak',
  createdAt: '2027-01-01T10:00:00.000Z',
  updatedAt: '2027-01-01T10:00:00.000Z',
  publishedVersion: 2,
  draftVersion: 3,
  versions: [
    version(3, 'draft', 'Intro with **bold**\n\n- first\n- second'),
    version(2, 'published'),
    version(1, 'archived'),
  ],
};

function renderPage(locale: 'en' | 'fa' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={messages[locale]} timeZone="UTC">
      <UiProvider dir={locale === 'fa' ? 'rtl' : 'ltr'}>
        <ContentAdmin />
      </UiProvider>
    </NextIntlClientProvider>,
  );
}

async function openEntry() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Open' }));
  await screen.findByTestId('content-editor');
  return user;
}

beforeEach(() => {
  session.permissions = ['content.read', 'content.write', 'content.publish'];
  http.get.mockImplementation((path: string) =>
    path === '/admin/content/entries'
      ? Promise.resolve({ items: [summary] })
      : Promise.resolve(entry),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('content form rules', () => {
  it('opens on the draft, else the published version', () => {
    expect(editorVersion(entry)?.version).toBe(3);
    expect(editorVersion({ ...entry, versions: entry.versions.slice(1) })?.version).toBe(2);
    expect(formOf(null).sortOrder).toBe('0');
  });

  it('builds the draft with the shared rules, or names the refused fields', () => {
    const form = formOf(version(1, 'draft'));
    expect(draftOfForm(form)).toEqual({
      draft: {
        titleEn: 'Title v1',
        titleFa: 'عنوان 1',
        bodyEn: 'Old text',
        bodyFa: 'متن **مهم**\n\n- یک\n- دو',
        sortOrder: 1,
      },
    });
    expect(
      draftOfForm({ ...form, bodyEn: '<script>x</script>', titleFa: '', sortOrder: 'x' }),
    ).toEqual({
      problems: { bodyEn: 'markup_not_allowed', titleFa: 'invalid', sortOrder: 'invalid' },
    });
    expect(draftOfForm({ ...form, titleEn: 'a\u202Eb' })).toEqual({
      problems: { titleEn: 'bidi_control' },
    });
  });
});

describe('ContentAdmin', () => {
  it('lists entries with their published and draft versions', async () => {
    renderPage();
    expect(await screen.findByText('Title v2')).toBeTruthy();
    expect(screen.getByText(/Published v2/)).toBeTruthy();
    expect(screen.getByText(/Draft v3/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New entry' })).toBeTruthy();
  });

  it('previews both languages side by side as text nodes (no markup injection)', async () => {
    renderPage();
    const user = await openEntry();
    const en = screen.getByTestId('content-preview-en');
    const fa = screen.getByTestId('content-preview-fa');
    expect(fa.getAttribute('dir')).toBe('rtl');
    expect(en.getAttribute('dir')).toBe('ltr');
    expect(within(en).getByText('bold').tagName).toBe('STRONG');
    expect(within(en).getAllByRole('listitem')).toHaveLength(2);
    expect(within(fa).getByText('مهم').tagName).toBe('STRONG');

    const body = screen.getByLabelText('Text (English)');
    await user.clear(body);
    await user.type(body, 'Hi <b>x</b>');
    expect(en.querySelector('b')).toBeNull();
    expect(en.textContent).toContain('Hi <b>x</b>');
  });

  it('saves the draft with a request key, then publishes the saved version after confirmation', async () => {
    http.put.mockResolvedValue({ changed: true, entry });
    http.post.mockResolvedValue({
      changed: true,
      entry: {
        ...entry,
        publishedVersion: 3,
        draftVersion: null,
        versions: [{ ...entry.versions[0]!, status: 'published' }, ...entry.versions.slice(1)],
      },
    });
    renderPage();
    const user = await openEntry();

    await user.type(screen.getByLabelText('Title (English)'), '!');
    // Unsaved edits: publishing is disabled until the previewed text is saved.
    expect((screen.getByRole('button', { name: 'Publish v3' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(http.put).toHaveBeenCalledTimes(1));
    const [path, body] = http.put.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`/admin/content/entries/${ID}/draft`);
    expect(body).toMatchObject({ draft: { titleEn: 'Title v3!', sortOrder: 1 } });
    expect(body.requestKey).toMatch(UUID);
    expect(await screen.findByText('Draft saved.')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Publish v3' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Publish v3?')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(await within(dialog).findByText('Enter a reason of 3 to 200 characters.')).toBeTruthy();
    expect(http.post).not.toHaveBeenCalled();
    await user.type(within(dialog).getByLabelText(/Reason/), 'fix wording');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    const [publishPath, publishBody] = http.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(publishPath).toBe(`/admin/content/entries/${ID}/publish`);
    expect(publishBody).toMatchObject({ version: 3, reason: 'fix wording' });
    expect(publishBody.requestKey).toMatch(UUID);
    expect(await screen.findByText(/recorded in the audit log/)).toBeTruthy();
  });

  it('rolls back to an archived version and unpublishes, each with a reason', async () => {
    http.post.mockResolvedValue({ changed: true, entry });
    renderPage();
    const user = await openEntry();
    await user.click(screen.getByRole('button', { name: 'Roll back to v1' }));
    let dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Reason/), 'bad edit');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    expect(http.post.mock.calls[0]?.[0]).toBe(`/admin/content/entries/${ID}/rollback`);
    expect(http.post.mock.calls[0]?.[1]).toMatchObject({ version: 1, reason: 'bad edit' });

    await user.click(screen.getByRole('button', { name: 'Unpublish' }));
    dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Reason/), 'outdated');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(2));
    expect(http.post.mock.calls[1]?.[0]).toBe(`/admin/content/entries/${ID}/unpublish`);
    expect(http.post.mock.calls[1]?.[1]).not.toHaveProperty('version');
  });

  it('shows a refused field instead of sending it', async () => {
    renderPage();
    const user = await openEntry();
    const body = screen.getByLabelText('Text (Persian)');
    await user.clear(body);
    await user.type(body, '<img src=x>');
    await user.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByText(/HTML-like markup isn't allowed/)).toBeTruthy();
    expect(http.put).not.toHaveBeenCalled();
  });

  it('gives a read-only role (content.read) no way to change anything', async () => {
    session.permissions = ['content.read'];
    renderPage();
    await openEntry();
    expect(screen.queryByRole('button', { name: 'New entry' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Publish/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Roll back/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unpublish' })).toBeNull();
    expect((screen.getByLabelText('Title (English)') as HTMLInputElement).disabled).toBe(true);
  });

  it('lets a writer without content.publish save but not publish', async () => {
    session.permissions = ['content.read', 'content.write'];
    renderPage();
    await openEntry();
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Publish/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unpublish' })).toBeNull();
  });

  it('renders in Persian (RTL) with the same structure', async () => {
    renderPage('fa');
    expect(await screen.findByText('محتوای راهنما')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'مدخل تازه' })).toBeTruthy();
  });
});
