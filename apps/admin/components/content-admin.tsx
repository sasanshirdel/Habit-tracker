'use client';

import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  NativeSelect,
  Skeleton,
} from '@habit/ui';
import {
  CONTENT_LIMITS,
  CONTENT_SLUG_PATTERN,
  contentDraftSchema,
  type ContentTextProblem,
} from '@habit/shared-validation';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type {
  ContentDraftText,
  ContentEntry,
  ContentEntryKind,
  ContentEntrySummary,
  ContentVersion,
  ContentWriteResult,
} from '@/lib/api/types';
import { hasPermission } from '@/lib/navigation/nav';
import { Code, newRequestKey, validReason } from './billing-shared';
import { ContentBlocks } from './content-blocks';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { useSession } from './session-provider';

/** The editable fields of a version (sort order as text while typing). */
export interface ContentForm {
  titleEn: string;
  titleFa: string;
  bodyEn: string;
  bodyFa: string;
  sortOrder: string;
}

export type ContentField = keyof ContentForm;

const EMPTY_FORM: ContentForm = {
  titleEn: '',
  titleFa: '',
  bodyEn: '',
  bodyFa: '',
  sortOrder: '0',
};

/** The version the editor opens on: the draft, else the published one, else the newest. */
export function editorVersion(entry: ContentEntry): ContentVersion | null {
  return (
    entry.versions.find((v) => v.status === 'draft') ??
    entry.versions.find((v) => v.status === 'published') ??
    entry.versions[0] ??
    null
  );
}

export function formOf(version: ContentVersion | null): ContentForm {
  if (!version) return EMPTY_FORM;
  return {
    titleEn: version.titleEn,
    titleFa: version.titleFa,
    bodyEn: version.bodyEn,
    bodyFa: version.bodyFa,
    sortOrder: String(version.sortOrder),
  };
}

export type FormProblems = Partial<Record<ContentField, ContentTextProblem | 'invalid'>>;

/**
 * The API's draft body, or the fields the shared rules refuse (the same `contentDraftSchema` the
 * API validates with — UX only, the API decides).
 */
export function draftOfForm(
  form: ContentForm,
): { draft: ContentDraftText } | { problems: FormProblems } {
  const sortOrder = /^\d+$/.test(form.sortOrder.trim()) ? Number(form.sortOrder.trim()) : NaN;
  const parsed = contentDraftSchema.safeParse({
    titleEn: form.titleEn,
    titleFa: form.titleFa,
    bodyEn: form.bodyEn,
    bodyFa: form.bodyFa,
    sortOrder,
  });
  if (parsed.success) return { draft: parsed.data };
  const problems: FormProblems = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path[0] as ContentField;
    const problem =
      issue.code === 'custom'
        ? ((issue.params as { problem?: ContentTextProblem } | undefined)?.problem ?? 'invalid')
        : 'invalid';
    problems[field] ??= problem;
  }
  return { problems };
}

type PublishAction =
  | { kind: 'publish'; version: number }
  | { kind: 'rollback'; version: number }
  | { kind: 'unpublish' };

/**
 * Help content administration (P10-10 part 1, ADR-0097). With `content.read`: every entry with its
 * published / draft version, and each entry's versions with a side-by-side fa / en preview built
 * from the same text model the web app renders. With `content.write`: create an entry, save or
 * discard its draft. With `content.publish`: publish the saved draft, roll back to an archived
 * version, unpublish — each with a reason, a per-attempt request key and a confirmation; customers
 * see the change at once. The API enforces every permission and every text rule.
 */
export function ContentAdmin() {
  const t = useTranslations('content');
  const { session } = useSession();
  const permissions = session?.permissions ?? [];
  const canWrite = hasPermission(permissions, 'content.write');
  const canPublish = hasPermission(permissions, 'content.publish');
  const [entries, setEntries] = useState<readonly ContentEntrySummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<string | 'new' | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await adminApi.get<{ items: ContentEntrySummary[] }>('/admin/content/entries');
      setEntries(res.items);
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load();
  }, [load]);

  return (
    <section className="space-y-8">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      <Alert tone="info">{t('format')}</Alert>
      <section className="space-y-3" aria-labelledby="content-list-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="content-list-heading" className="text-lg font-semibold">
            {t('list.title')}
          </h2>
          {canWrite ? (
            <Button type="button" variant="outline" onClick={() => setSelected('new')}>
              {t('list.new')}
            </Button>
          ) : null}
        </div>
        {entries === null ? (
          error ? (
            <ErrorAlert error={error} />
          ) : (
            <Skeleton className="h-32 w-full" />
          )
        ) : entries.length === 0 ? (
          <EmptyState title={t('list.empty')} />
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {entries.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                <div className="space-y-0.5">
                  <p className="font-medium" dir="auto">
                    {entry.titleEn}
                  </p>
                  <p className="text-sm" dir="rtl" lang="fa">
                    {entry.titleFa}
                  </p>
                  <p className="text-xs text-text-secondary">
                    {t(`kind.${entry.kind}`)} · <Code>{entry.slug}</Code> ·{' '}
                    {entry.publishedVersion === null
                      ? t('list.notPublished')
                      : t('list.published', { version: entry.publishedVersion })}
                    {entry.draftVersion === null
                      ? ''
                      : ` · ${t('list.draft', { version: entry.draftVersion })}`}
                  </p>
                </div>
                <Button
                  type="button"
                  variant={selected === entry.id ? 'primary' : 'outline'}
                  onClick={() => setSelected(entry.id)}
                >
                  {t('list.open')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {selected === 'new' ? (
        <NewEntry
          onCreated={(entry) => {
            setSelected(entry.id);
            void load();
          }}
          onCancel={() => setSelected(null)}
        />
      ) : selected ? (
        <EntryEditor
          key={selected}
          entryId={selected}
          canWrite={canWrite}
          canPublish={canPublish}
          onChanged={() => void load()}
        />
      ) : null}
    </section>
  );
}

function ProblemText({ problem }: { problem: ContentTextProblem | 'invalid' | undefined }) {
  const t = useTranslations('content.problems');
  if (!problem) return null;
  return <p className="text-xs text-danger">{t(problem)}</p>;
}

const TEXTAREA =
  'w-full min-w-0 rounded-md border border-border-strong bg-transparent px-3 py-2 text-base text-text-primary outline-none placeholder:text-text-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50 aria-invalid:border-danger disabled:opacity-50 md:text-sm';

/** The bilingual fields with a live side-by-side preview. */
function DraftFields({
  form,
  problems,
  disabled,
  onChange,
}: {
  form: ContentForm;
  problems: FormProblems;
  disabled: boolean;
  onChange: (field: ContentField, value: string) => void;
}) {
  const t = useTranslations('content');
  const langs = [
    { lang: 'en' as const, title: 'titleEn' as const, body: 'bodyEn' as const },
    { lang: 'fa' as const, title: 'titleFa' as const, body: 'bodyFa' as const },
  ];
  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        {langs.map(({ lang, title, body }) => (
          <div key={lang} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor={`content-${title}`}>{t(`editor.${title}`)}</Label>
              <Input
                id={`content-${title}`}
                dir={lang === 'fa' ? 'rtl' : 'ltr'}
                lang={lang}
                value={form[title]}
                maxLength={CONTENT_LIMITS.titleMaxLength}
                disabled={disabled}
                aria-invalid={problems[title] ? true : undefined}
                onChange={(event) => onChange(title, event.target.value)}
              />
              <ProblemText problem={problems[title]} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`content-${body}`}>{t(`editor.${body}`)}</Label>
              <textarea
                id={`content-${body}`}
                className={TEXTAREA}
                dir={lang === 'fa' ? 'rtl' : 'ltr'}
                lang={lang}
                rows={10}
                value={form[body]}
                maxLength={CONTENT_LIMITS.bodyMaxLength}
                disabled={disabled}
                aria-invalid={problems[body] ? true : undefined}
                onChange={(event) => onChange(body, event.target.value)}
              />
              <ProblemText problem={problems[body]} />
            </div>
          </div>
        ))}
      </div>
      <div className="max-w-40 space-y-1.5">
        <Label htmlFor="content-sortOrder">{t('editor.sortOrder')}</Label>
        <Input
          id="content-sortOrder"
          inputMode="numeric"
          dir="ltr"
          value={form.sortOrder}
          disabled={disabled}
          aria-invalid={problems.sortOrder ? true : undefined}
          onChange={(event) => onChange('sortOrder', event.target.value)}
        />
        <ProblemText problem={problems.sortOrder} />
      </div>
      <section className="space-y-2" aria-labelledby="content-preview-heading">
        <h3 id="content-preview-heading" className="font-semibold">
          {t('editor.preview')}
        </h3>
        <div className="grid gap-4 lg:grid-cols-2" data-testid="content-preview">
          {langs.map(({ lang, title, body }) => (
            <article
              key={lang}
              className="space-y-2 rounded-md border border-border p-4"
              lang={lang}
              dir={lang === 'fa' ? 'rtl' : 'ltr'}
              data-testid={`content-preview-${lang}`}
            >
              <h4 className="font-semibold">{form[title]}</h4>
              <ContentBlocks body={form[body]} lang={lang} />
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

function NewEntry({
  onCreated,
  onCancel,
}: {
  onCreated: (entry: ContentEntry) => void;
  onCancel: () => void;
}) {
  const t = useTranslations('content');
  const [kind, setKind] = useState<ContentEntryKind>('help_article');
  const [slug, setSlug] = useState('');
  const [form, setForm] = useState<ContentForm>(EMPTY_FORM);
  const [problems, setProblems] = useState<FormProblems>({});
  const [badSlug, setBadSlug] = useState(false);
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const slugOk = slug.length <= CONTENT_LIMITS.slugMaxLength && CONTENT_SLUG_PATTERN.test(slug);
    setBadSlug(!slugOk);
    const result = draftOfForm(form);
    if ('problems' in result) {
      setProblems(result.problems);
      return;
    }
    setProblems({});
    if (!slugOk) return;
    setBusy(true);
    setError(null);
    try {
      const res = await adminApi.post<ContentWriteResult>('/admin/content/entries', {
        kind,
        slug,
        draft: result.draft,
        requestKey,
      });
      onCreated(res.entry);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="space-y-4 rounded-md border border-border p-4"
      aria-labelledby="content-new-heading"
      onSubmit={(event) => void submit(event)}
    >
      <h2 id="content-new-heading" className="text-lg font-semibold">
        {t('new.title')}
      </h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="content-kind">{t('new.kind')}</Label>
          <NativeSelect
            id="content-kind"
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as ContentEntryKind);
              setRequestKey(newRequestKey());
            }}
          >
            <option value="help_article">{t('kind.help_article')}</option>
            <option value="faq">{t('kind.faq')}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="content-slug">{t('new.slug')}</Label>
          <Input
            id="content-slug"
            dir="ltr"
            value={slug}
            maxLength={CONTENT_LIMITS.slugMaxLength}
            aria-invalid={badSlug || undefined}
            onChange={(event) => {
              setSlug(event.target.value);
              setRequestKey(newRequestKey());
            }}
          />
          <p className={`text-xs ${badSlug ? 'text-danger' : 'text-text-secondary'}`}>
            {t('new.slugHint')}
          </p>
        </div>
      </div>
      <DraftFields
        form={form}
        problems={problems}
        disabled={busy}
        onChange={(field, value) => {
          setForm((f) => ({ ...f, [field]: value }));
          setRequestKey(newRequestKey());
        }}
      />
      <ErrorAlert error={error} />
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={busy}>
          {t('new.create')}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  );
}

function EntryEditor({
  entryId,
  canWrite,
  canPublish,
  onChanged,
}: {
  entryId: string;
  canWrite: boolean;
  canPublish: boolean;
  onChanged: () => void;
}) {
  const t = useTranslations('content');
  const dateTime = useDateTime();
  const [entry, setEntry] = useState<ContentEntry | null>(null);
  const [form, setForm] = useState<ContentForm>(EMPTY_FORM);
  const [dirty, setDirty] = useState(false);
  const [problems, setProblems] = useState<FormProblems>({});
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<'saved' | 'unchanged' | 'done' | null>(null);
  const [saveKey, setSaveKey] = useState(newRequestKey);
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<PublishAction | null>(null);
  const [reason, setReason] = useState('');
  const [invalidReason, setInvalidReason] = useState(false);
  const [actionKey, setActionKey] = useState(newRequestKey);

  const adopt = useCallback((next: ContentEntry) => {
    setEntry(next);
    setForm(formOf(editorVersion(next)));
    setDirty(false);
    setProblems({});
  }, []);

  useEffect(() => {
    let live = true;
    adminApi
      .get<ContentEntry>(`/admin/content/entries/${entryId}`)
      .then((res) => {
        if (live) adopt(res);
      })
      .catch((caught: unknown) => {
        if (live) setError(caught);
      });
    return () => {
      live = false;
    };
  }, [entryId, adopt]);

  async function write(run: () => Promise<ContentWriteResult>, done: 'saved' | 'done') {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await run();
      adopt(res.entry);
      setNotice(res.changed ? done : 'unchanged');
      onChanged();
      return true;
    } catch (caught) {
      setError(caught);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function saveDraft() {
    const result = draftOfForm(form);
    if ('problems' in result) {
      setProblems(result.problems);
      return;
    }
    setProblems({});
    const ok = await write(
      () =>
        adminApi.put<ContentWriteResult>(`/admin/content/entries/${entryId}/draft`, {
          draft: result.draft,
          requestKey: saveKey,
        }),
      'saved',
    );
    if (ok) setSaveKey(newRequestKey());
  }

  async function discardDraft() {
    const ok = await write(
      () =>
        adminApi.post<ContentWriteResult>(`/admin/content/entries/${entryId}/draft/discard`, {
          requestKey: saveKey,
        }),
      'done',
    );
    if (ok) setSaveKey(newRequestKey());
  }

  function start(next: PublishAction) {
    setAction(next);
    setReason('');
    setInvalidReason(false);
    setNotice(null);
    setActionKey(newRequestKey());
  }

  async function confirm() {
    if (!action) return;
    if (!validReason(reason)) {
      setInvalidReason(true);
      return;
    }
    const current = action;
    setAction(null);
    const path =
      current.kind === 'unpublish'
        ? `/admin/content/entries/${entryId}/unpublish`
        : `/admin/content/entries/${entryId}/${current.kind}`;
    const body =
      current.kind === 'unpublish'
        ? { reason: reason.trim(), requestKey: actionKey }
        : { version: current.version, reason: reason.trim(), requestKey: actionKey };
    await write(() => adminApi.post<ContentWriteResult>(path, body), 'done');
  }

  if (!entry) {
    return error ? <ErrorAlert error={error} /> : <Skeleton className="h-64 w-full" />;
  }

  const draft = entry.versions.find((v) => v.status === 'draft') ?? null;
  const archived = entry.versions.filter((v) => v.status === 'archived');

  return (
    <section
      className="space-y-4 rounded-md border border-border p-4"
      aria-labelledby="content-editor-heading"
      data-testid="content-editor"
    >
      <div className="space-y-1">
        <h2 id="content-editor-heading" className="text-lg font-semibold">
          {t('editor.title', { slug: entry.slug })}
        </h2>
        <p className="text-sm text-text-secondary">
          {t(`kind.${entry.kind}`)} ·{' '}
          {entry.publishedVersion === null
            ? t('list.notPublished')
            : t('list.published', { version: entry.publishedVersion })}
          {draft ? ` · ${t('list.draft', { version: draft.version })}` : ''}
        </p>
        <p className="text-xs text-text-secondary">
          {draft
            ? t('editor.editingDraft', { version: draft.version })
            : canWrite
              ? t('editor.newDraft')
              : t('editor.readOnly')}
        </p>
      </div>
      <DraftFields
        form={form}
        problems={problems}
        disabled={!canWrite || busy}
        onChange={(field, value) => {
          setForm((f) => ({ ...f, [field]: value }));
          setDirty(true);
          setSaveKey(newRequestKey());
        }}
      />
      {notice ? (
        <Alert tone="success">
          {notice === 'saved' ? t('saved') : notice === 'done' ? t('done') : t('unchanged')}
        </Alert>
      ) : null}
      <ErrorAlert error={error} />
      <div className="flex flex-wrap gap-3">
        {canWrite ? (
          <Button type="button" disabled={busy || !dirty} onClick={() => void saveDraft()}>
            {t('actions.save')}
          </Button>
        ) : null}
        {canWrite && draft ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void discardDraft()}
          >
            {t('actions.discard')}
          </Button>
        ) : null}
        {canPublish && draft ? (
          <Button
            type="button"
            disabled={busy || dirty}
            onClick={() => start({ kind: 'publish', version: draft.version })}
          >
            {t('actions.publish', { version: draft.version })}
          </Button>
        ) : null}
        {canPublish && entry.publishedVersion !== null ? (
          <Button
            type="button"
            variant="danger"
            disabled={busy}
            onClick={() => start({ kind: 'unpublish' })}
          >
            {t('actions.unpublish')}
          </Button>
        ) : null}
      </div>
      {canPublish && draft && dirty ? (
        <p className="text-xs text-text-secondary">{t('editor.saveBeforePublish')}</p>
      ) : null}

      <section className="space-y-2" aria-labelledby="content-versions-heading">
        <h3 id="content-versions-heading" className="font-semibold">
          {t('versions.title')}
        </h3>
        <ul className="space-y-1 text-sm">
          {entry.versions.map((v) => (
            <li key={v.version} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                {t('versions.row', {
                  version: v.version,
                  status: t(`status.${v.status}`),
                  at: dateTime(v.publishedAt ?? v.updatedAt),
                })}
              </span>
              {canPublish && v.status === 'archived' ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => start({ kind: 'rollback', version: v.version })}
                >
                  {t('actions.rollback', { version: v.version })}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
        {archived.length > 0 ? (
          <p className="text-xs text-text-secondary">{t('versions.rollbackHint')}</p>
        ) : null}
      </section>

      <Dialog open={action !== null} onOpenChange={(openNow) => !openNow && setAction(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {action
                ? t(`confirm.${action.kind}.title`, {
                    version: action.kind === 'unpublish' ? 0 : action.version,
                  })
                : ''}
            </DialogTitle>
            <DialogDescription>
              {action ? t(`confirm.${action.kind}.description`) : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="content-action-reason">{t('reason')}</Label>
            <Input
              id="content-action-reason"
              maxLength={200}
              value={reason}
              aria-invalid={invalidReason || undefined}
              onChange={(event) => setReason(event.target.value)}
            />
            {invalidReason ? <Alert tone="danger">{t('reasonInvalid')}</Alert> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAction(null)}>
              {t('cancel')}
            </Button>
            <Button
              type="button"
              variant={action?.kind === 'unpublish' ? 'danger' : 'primary'}
              disabled={busy}
              onClick={() => void confirm()}
            >
              {t('confirmButton')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
