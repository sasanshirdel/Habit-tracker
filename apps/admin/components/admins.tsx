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
  Input,
  Label,
  NativeSelect,
  Skeleton,
} from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import { ADMIN_ROLES, type AdminSummary, type Invitation } from '@/lib/api/types';
import { INVITABLE_ROLES, roleKey, statusKey } from '@/lib/auth/roles';
import { hasPermission } from '@/lib/navigation/nav';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { useSession } from './session-provider';
import { StepUpCancelled, useStepUp } from './step-up-provider';

/** The enrolment link an inviter hands over: the token in the fragment, never in a query. */
export function enrolmentLink(origin: string, locale: string, token: string): string {
  return `${origin}/${locale}/enrol#token=${encodeURIComponent(token)}`;
}

/**
 * Admins (P10-06): the list (`admins.read`), invitations and re-issue (`admins.invite`), disable /
 * enable (`admins.disable`) and role changes (`admins.roles.change`, Owner only). Writes need a
 * fresh step-up, asked for when the API requires it (ADR-0086). Buttons follow the permissions;
 * the API refuses everything else (rank rules, last Owner) with a localized code.
 */
export function Admins() {
  const t = useTranslations('admins');
  const tr = useTranslations('roles');
  const ts = useTranslations('statuses');
  const tc = useTranslations('common');
  const locale = useLocale();
  const { session } = useSession();
  const withStepUp = useStepUp();
  const dateTime = useDateTime();
  const permissions = session?.permissions ?? [];
  const [items, setItems] = useState<readonly AdminSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<string>('read_only_analyst');
  const [inviteError, setInviteError] = useState<unknown>(null);
  const [issued, setIssued] = useState<{ email: string; link: string; expiresAt: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const list = await adminApi.get<{ items: AdminSummary[] }>('/admin/admins');
      setItems(list.items);
      setError(null);
    } catch (caught) {
      setError(caught);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load();
  }, [load]);

  async function act(run: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await withStepUp(run);
      await load();
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function onInvite(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setInviteError(null);
    try {
      const result = await withStepUp(() =>
        adminApi.post<Invitation>('/admin/admins/invitations', { email, role }),
      );
      setIssued({
        email,
        link: enrolmentLink(window.location.origin, locale, result.enrolmentToken),
        expiresAt: result.expiresAt,
      });
      setEmail('');
      await load();
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setInviteError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function reissue(admin: AdminSummary) {
    setBusy(true);
    setError(null);
    try {
      const result = await withStepUp(() =>
        adminApi.post<Invitation>(`/admin/admins/${admin.id}/invitation`),
      );
      setIssued({
        email: admin.email,
        link: enrolmentLink(window.location.origin, locale, result.enrolmentToken),
        expiresAt: result.expiresAt,
      });
      setInviteOpen(true);
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  const canInvite = hasPermission(permissions, 'admins.invite');
  const canDisable = hasPermission(permissions, 'admins.disable');
  const canChangeRole = hasPermission(permissions, 'admins.roles.change');
  const selfId = session?.admin?.id;

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        {canInvite ? (
          <Button
            type="button"
            onClick={() => {
              setIssued(null);
              setInviteError(null);
              setInviteOpen(true);
            }}
          >
            {t('invite')}
          </Button>
        ) : null}
      </div>
      <ErrorAlert error={error} />
      {items === null ? (
        error ? null : (
          <Skeleton className="h-24 w-full" />
        )
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-start text-sm">
            <thead className="text-text-secondary">
              <tr>
                <th scope="col" className="py-2 text-start font-medium">
                  {t('email')}
                </th>
                <th scope="col" className="py-2 text-start font-medium">
                  {t('role')}
                </th>
                <th scope="col" className="py-2 text-start font-medium">
                  {t('status')}
                </th>
                <th scope="col" className="py-2 text-start font-medium">
                  {t('mfa')}
                </th>
                <th scope="col" className="py-2 text-start font-medium">
                  {t('created')}
                </th>
                <th scope="col" className="py-2 text-start font-medium">
                  {t('actions')}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((admin) => {
                const self = admin.id === selfId;
                return (
                  <tr key={admin.id} className="border-t border-border align-top">
                    <td className="py-2 pe-3" dir="ltr">
                      {admin.email}
                      {self ? <span className="ms-2 text-text-secondary">({t('you')})</span> : null}
                    </td>
                    <td className="py-2 pe-3">
                      {canChangeRole && !self && admin.role !== 'owner' ? (
                        <NativeSelect
                          aria-label={t('changeRoleFor', { email: admin.email })}
                          value={admin.role}
                          disabled={busy}
                          onChange={(event) => {
                            const next = event.target.value;
                            void act(() =>
                              adminApi.put(`/admin/admins/${admin.id}/role`, { role: next }),
                            );
                          }}
                        >
                          {INVITABLE_ROLES.map((value) => (
                            <option key={value} value={value}>
                              {tr(value)}
                            </option>
                          ))}
                        </NativeSelect>
                      ) : (
                        tr(roleKey(admin.role))
                      )}
                    </td>
                    <td className="py-2 pe-3">{ts(statusKey(admin.status))}</td>
                    <td className="py-2 pe-3">{admin.mfaEnrolled ? tc('yes') : tc('no')}</td>
                    <td className="py-2 pe-3">{dateTime(admin.createdAt)}</td>
                    <td className="py-2">
                      <div className="flex flex-wrap gap-2">
                        {canInvite && admin.status === 'pending' ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void reissue(admin)}
                          >
                            {t('reissue')}
                          </Button>
                        ) : null}
                        {canDisable && !self && admin.status === 'active' ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="danger"
                            disabled={busy}
                            onClick={() =>
                              void act(() => adminApi.post(`/admin/admins/${admin.id}/disable`))
                            }
                          >
                            {t('disable')}
                          </Button>
                        ) : null}
                        {canDisable && !self && admin.status === 'disabled' ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() =>
                              void act(() => adminApi.post(`/admin/admins/${admin.id}/enable`))
                            }
                          >
                            {t('enable')}
                          </Button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
        <DialogContent closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{issued ? t('issuedTitle') : t('inviteTitle')}</DialogTitle>
            <DialogDescription>
              {issued ? t('issuedDescription') : t('inviteDescription')}
            </DialogDescription>
          </DialogHeader>
          {issued ? (
            <div className="space-y-3 text-sm">
              <p dir="ltr">{issued.email}</p>
              <Alert tone="info">
                {t('issuedOnce', { expiresAt: dateTime(issued.expiresAt) })}
              </Alert>
              <p
                dir="ltr"
                className="rounded-md border border-border bg-surface-secondary p-3 font-mono text-xs break-all"
                data-testid="enrolment-link"
              >
                {issued.link}
              </p>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void navigator.clipboard?.writeText(issued.link)}
                >
                  {t('copy')}
                </Button>
                <Button type="button" onClick={() => setInviteOpen(false)}>
                  {tc('done')}
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <form onSubmit={onInvite} className="space-y-4" noValidate>
              <div className="space-y-1.5">
                <Label htmlFor="invite-email">{t('email')}</Label>
                <Input
                  id="invite-email"
                  type="email"
                  dir="ltr"
                  autoComplete="off"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="invite-role">{t('role')}</Label>
                <NativeSelect
                  id="invite-role"
                  value={role}
                  onChange={(event) => setRole(event.target.value)}
                >
                  {ADMIN_ROLES.filter((value) => value !== 'owner').map((value) => (
                    <option key={value} value={value}>
                      {tr(value)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <ErrorAlert error={inviteError} />
              <DialogFooter>
                <Button type="submit" disabled={busy || !email}>
                  {t('send')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
