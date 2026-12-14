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
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type {
  AdminUserActionResult,
  AdminUserDetail,
  AdminUserList,
  AdminUserSummary,
} from '@/lib/api/types';
import { hasPermission } from '@/lib/navigation/nav';
import { validReason } from './billing-admin';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { useSession } from './session-provider';
import { StepUpCancelled, useStepUp } from './step-up-provider';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The directory query from the search field: an exact account id or a full e-mail address (the
 * API does no prefix or fuzzy search); empty → the newest accounts; anything else → invalid.
 */
export function directoryQuery(text: string): { q?: string } | null {
  const value = text.trim();
  if (value === '') return {};
  if (UUID.test(value)) return { q: value.toLowerCase() };
  if (value.includes('@') && value.length >= 3 && value.length <= 254) return { q: value };
  return null;
}

/** A user action of the detail panel. */
export type UserAction = 'suspend' | 'restore' | 'sign-out';

function Code({ children }: { children: string }) {
  return (
    <span className="font-mono text-xs" dir="ltr">
      {children}
    </span>
  );
}

/**
 * User management (P10-07 part 1, ADR-0094): find an account by exact id or e-mail, or page
 * through the newest accounts (optionally only active / suspended); open one to see its account
 * metadata — never habits, journal, check-ins or AI content — and, with `users.suspend`, suspend,
 * restore or sign it out everywhere: each asks for a reason, a confirmation and a fresh step-up,
 * and is audited. The e-mail is masked unless the role holds `users.email.read`. Every search and
 * every opened account is audited by the API, which enforces all of it.
 */
export function UsersAdmin() {
  const t = useTranslations('users');
  const { session } = useSession();
  const canAct = hasPermission(session?.permissions ?? [], 'users.suspend');
  const dateTime = useDateTime();
  const [text, setText] = useState('');
  const [status, setStatus] = useState('');
  const [filter, setFilter] = useState<{ q?: string; status?: string }>({});
  const [invalidQuery, setInvalidQuery] = useState(false);
  const [items, setItems] = useState<readonly AdminUserSummary[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<AdminUserDetail | null>(null);
  const [detailError, setDetailError] = useState<unknown>(null);

  const load = useCallback(
    async (after: string | null) => {
      try {
        const page = await adminApi.get<AdminUserList>('/admin/users', {
          ...(filter.q ? { q: filter.q } : {}),
          ...(filter.status ? { status: filter.status } : {}),
          ...(after ? { cursor: after } : {}),
        });
        setItems((list) => (after && list ? [...list, ...page.items] : page.items));
        setCursor(page.nextCursor);
        setError(null);
      } catch (caught) {
        setError(caught);
      }
    },
    [filter],
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load(null);
  }, [load]);

  function onSearch(event: FormEvent) {
    event.preventDefault();
    const query = directoryQuery(text);
    setInvalidQuery(query === null);
    if (query === null) return;
    setItems(null);
    setFilter({ ...query, ...(status ? { status } : {}) });
  }

  async function open(id: string) {
    setDetailError(null);
    try {
      setSelected(await adminApi.get<AdminUserDetail>(`/admin/users/${id}`));
    } catch (caught) {
      setSelected(null);
      setDetailError(caught);
    }
  }

  function onChanged(user: AdminUserDetail) {
    setSelected(user);
    setItems(
      (list) => list?.map((item) => (item.id === user.id ? { ...item, ...user } : item)) ?? list,
    );
  }

  return (
    <section className="space-y-8">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-sm text-text-secondary">{t('description')}</p>
      </div>
      <Alert tone="info">{t('privacy')}</Alert>

      <form onSubmit={onSearch} className="flex flex-wrap items-end gap-3" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="users-query">{t('queryLabel')}</Label>
          <Input
            id="users-query"
            dir="ltr"
            value={text}
            aria-invalid={invalidQuery || undefined}
            onChange={(event) => setText(event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="users-status">{t('statusLabel')}</Label>
          <NativeSelect
            id="users-status"
            value={status}
            onChange={(event) => setStatus(event.target.value)}
          >
            <option value="">{t('statusAll')}</option>
            <option value="active">{t('status.active')}</option>
            <option value="suspended">{t('status.suspended')}</option>
          </NativeSelect>
        </div>
        <Button type="submit">{t('search')}</Button>
      </form>
      {invalidQuery ? <Alert tone="danger">{t('queryInvalid')}</Alert> : null}
      <ErrorAlert error={error} />

      {items === null ? (
        error ? null : (
          <Skeleton className="h-24 w-full" />
        )
      ) : items.length === 0 ? (
        <EmptyState title={t('empty')} />
      ) : (
        <div className="space-y-3">
          <ul
            className="divide-y divide-border rounded-md border border-border"
            data-testid="users-list"
          >
            {items.map((user) => (
              <li key={user.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="space-y-0.5 text-sm">
                  <p className="font-medium">
                    <Code>{user.email}</Code>
                  </p>
                  <p className="text-xs text-text-secondary">
                    {t(`status.${user.status}`)} ·{' '}
                    {user.plan ? t('plan', { plan: user.plan.key }) : t('freePlan')} ·{' '}
                    {t('created', { at: dateTime(user.createdAt) })}
                    {user.lastActiveOn ? ` · ${t('lastActive', { day: user.lastActiveOn })}` : ''}
                  </p>
                </div>
                <Button type="button" variant="outline" onClick={() => void open(user.id)}>
                  {t('open')}
                </Button>
              </li>
            ))}
          </ul>
          {cursor ? (
            <Button type="button" variant="outline" onClick={() => void load(cursor)}>
              {t('more')}
            </Button>
          ) : null}
        </div>
      )}

      <ErrorAlert error={detailError} />
      {selected ? <UserDetail user={selected} canAct={canAct} onChanged={onChanged} /> : null}
    </section>
  );
}

function UserDetail({
  user,
  canAct,
  onChanged,
}: {
  user: AdminUserDetail;
  canAct: boolean;
  onChanged: (user: AdminUserDetail) => void;
}) {
  const t = useTranslations('users');
  const dateTime = useDateTime();
  const withStepUp = useStepUp();
  const [action, setAction] = useState<UserAction | null>(null);
  const [reason, setReason] = useState('');
  const [requestKey, setRequestKey] = useState(() => globalThis.crypto.randomUUID());
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<'changed' | 'unchanged' | null>(null);

  function start(next: UserAction) {
    setAction(next);
    setReason('');
    setInvalid(false);
    setNotice(null);
    setRequestKey(globalThis.crypto.randomUUID());
  }

  async function confirm() {
    if (!action) return;
    if (!validReason(reason)) return setInvalid(true);
    setBusy(true);
    setError(null);
    try {
      const result = await withStepUp(() =>
        adminApi.post<AdminUserActionResult>(`/admin/users/${user.id}/${action}`, {
          reason: reason.trim(),
          requestKey,
        }),
      );
      onChanged(result.user);
      setNotice(result.changed ? 'changed' : 'unchanged');
      setAction(null);
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
      setAction(null);
    } finally {
      setBusy(false);
    }
  }

  const rows: [string, string][] = [
    [t('detail.id'), user.id],
    [t('detail.email'), user.email],
    [t('detail.verified'), user.emailVerified ? t('yes') : t('no')],
    [t('detail.status'), t(`status.${user.status}`)],
    [t('detail.suspendedAt'), user.suspendedAt ? dateTime(user.suspendedAt) : '—'],
    [t('detail.created'), dateTime(user.createdAt)],
    [t('detail.locale'), user.locale ?? '—'],
    [t('detail.plan'), user.plan ? `${user.plan.key} (${user.plan.status})` : t('freePlan')],
    [t('detail.lastActive'), user.lastActiveOn ?? '—'],
    [t('detail.sessions'), String(user.activeSessions)],
  ];

  return (
    <section
      className="space-y-4 rounded-md border border-border p-4"
      aria-labelledby="user-detail-heading"
      data-testid="user-detail"
    >
      <h2 id="user-detail-heading" className="text-lg font-semibold">
        {t('detail.title')}
      </h2>
      {user.emailMasked ? <p className="text-xs text-text-secondary">{t('masked')}</p> : null}
      <dl className="grid gap-x-6 gap-y-2 text-sm md:grid-cols-2">
        {rows.map(([label, value]) => (
          <div key={label} className="flex flex-wrap gap-x-2">
            <dt className="text-text-secondary">{label}</dt>
            <dd className="font-medium" dir="auto">
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {notice ? (
        <Alert tone="success">{notice === 'changed' ? t('done') : t('unchanged')}</Alert>
      ) : null}
      <ErrorAlert error={error} />
      {canAct ? (
        <div className="flex flex-wrap gap-3">
          {user.status === 'active' ? (
            <Button type="button" variant="danger" onClick={() => start('suspend')}>
              {t('actions.suspend')}
            </Button>
          ) : (
            <Button type="button" onClick={() => start('restore')}>
              {t('actions.restore')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={user.activeSessions === 0}
            onClick={() => start('sign-out')}
          >
            {t('actions.signOut')}
          </Button>
        </div>
      ) : null}

      <Dialog open={action !== null} onOpenChange={(openNow) => !openNow && setAction(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{action ? t(`confirm.${action}.title`) : ''}</DialogTitle>
            <DialogDescription>
              {action ? t(`confirm.${action}.description`) : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="user-action-reason">{t('reason')}</Label>
            <Input
              id="user-action-reason"
              maxLength={200}
              value={reason}
              aria-invalid={invalid || undefined}
              onChange={(event) => setReason(event.target.value)}
            />
            {invalid ? <Alert tone="danger">{t('reasonInvalid')}</Alert> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAction(null)}>
              {t('cancel')}
            </Button>
            <Button
              type="button"
              variant={action === 'restore' ? 'primary' : 'danger'}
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
