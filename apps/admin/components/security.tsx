'use client';

import { Alert, Button, Input, Label, Skeleton } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type { MfaStatus, PasskeyRegistered, PasskeyView } from '@/lib/api/types';
import type { CreationOptionsJSON } from '@/lib/webauthn/webauthn';
import { createPasskey, passkeysSupported } from '@/lib/webauthn/webauthn';
import { ErrorAlert } from './error-text';
import { useDateTime } from './format';
import { RecoveryCodes } from './recovery-codes';
import { StepUpCancelled, useStepUp } from './step-up-provider';

/**
 * My security (P10-06, own account — `@AdminSelfService()` routes): second factors at a glance,
 * passkeys (list, add, remove; ADR-0088) and new recovery codes. Adding or removing a factor and
 * new codes need a fresh step-up (asked for when the API requires it); the last factor can never
 * be removed (409 `ADMIN_MFA_LAST_FACTOR`).
 */
export function Security() {
  const t = useTranslations('security');
  const tc = useTranslations('common');
  const withStepUp = useStepUp();
  const dateTime = useDateTime();
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [passkeys, setPasskeys] = useState<readonly PasskeyView[]>([]);
  const [name, setName] = useState('');
  const [codes, setCodes] = useState<readonly string[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [next, list] = await Promise.all([
        adminApi.get<MfaStatus>('/admin/mfa'),
        adminApi.get<{ passkeys: PasskeyView[] }>('/admin/mfa/passkeys'),
      ]);
      setStatus(next);
      setPasskeys(list.passkeys);
    } catch (caught) {
      setError(caught);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load();
  }, [load]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (caught) {
      if (!(caught instanceof StepUpCancelled)) setError(caught);
    } finally {
      setBusy(false);
    }
  }

  function onAdd(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const options = await withStepUp(() =>
        adminApi.post<CreationOptionsJSON>('/admin/mfa/passkeys/registration/options'),
      );
      const response = await createPasskey(options);
      const registered = await adminApi.post<PasskeyRegistered>(
        '/admin/mfa/passkeys/registration/verify',
        { response, ...(name.trim() ? { name: name.trim() } : {}) },
      );
      setName('');
      if (registered.recoveryCodes) setCodes(registered.recoveryCodes);
    });
  }

  function onRemove(id: string) {
    void run(async () => {
      await withStepUp(() => adminApi.delete(`/admin/mfa/passkeys/${id}`));
    });
  }

  function onRegenerate() {
    void run(async () => {
      const result = await withStepUp(() =>
        adminApi.post<{ recoveryCodes: string[] }>('/admin/mfa/recovery-codes'),
      );
      setCodes(result.recoveryCodes);
    });
  }

  if (!status) {
    return error ? <ErrorAlert error={error} /> : <Skeleton className="h-24 w-full max-w-2xl" />;
  }

  const canAdd = status.passkeys.available && passkeysSupported();
  return (
    <section className="max-w-2xl space-y-8">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <ErrorAlert error={error} />
      {codes ? <RecoveryCodes codes={codes} /> : null}

      <dl className="grid gap-4 text-sm sm:grid-cols-3">
        <div className="rounded-md border border-border bg-surface p-4">
          <dt className="text-text-secondary">{t('totp')}</dt>
          <dd className="mt-1 font-medium">{status.totp.enrolled ? tc('yes') : tc('no')}</dd>
        </div>
        <div className="rounded-md border border-border bg-surface p-4">
          <dt className="text-text-secondary">{t('passkeyCount')}</dt>
          <dd className="mt-1 font-medium">{status.passkeys.count}</dd>
        </div>
        <div className="rounded-md border border-border bg-surface p-4">
          <dt className="text-text-secondary">{t('recoveryRemaining')}</dt>
          <dd className="mt-1 font-medium">{status.recoveryCodesRemaining}</dd>
        </div>
      </dl>

      <section aria-labelledby="passkeys-title" className="space-y-3">
        <h2 id="passkeys-title" className="text-lg font-semibold">
          {t('passkeys')}
        </h2>
        {passkeys.length === 0 ? (
          <p className="text-sm text-text-secondary">{t('noPasskeys')}</p>
        ) : (
          <ul className="space-y-2">
            {passkeys.map((passkey) => (
              <li
                key={passkey.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-surface p-3 text-sm"
              >
                <div>
                  <p className="font-medium">{passkey.name}</p>
                  <p className="text-xs text-text-secondary">
                    {t('added', { date: dateTime(passkey.createdAt) })}
                    {' · '}
                    {passkey.lastUsedAt
                      ? t('lastUsed', { date: dateTime(passkey.lastUsedAt) })
                      : t('neverUsed')}
                    {passkey.backupEligible ? ` · ${t('synced')}` : ''}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={t('removeNamed', { name: passkey.name })}
                  onClick={() => onRemove(passkey.id)}
                >
                  {t('remove')}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {canAdd ? (
          <form onSubmit={onAdd} className="flex flex-wrap items-end gap-3" noValidate>
            <div className="space-y-1.5">
              <Label htmlFor="passkey-name">{t('passkeyName')}</Label>
              <Input
                id="passkey-name"
                maxLength={64}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <Button type="submit" disabled={busy}>
              {t('addPasskey')}
            </Button>
          </form>
        ) : (
          <Alert tone="info">{t('passkeysUnavailable')}</Alert>
        )}
      </section>

      <section aria-labelledby="recovery-title" className="space-y-3">
        <h2 id="recovery-title" className="text-lg font-semibold">
          {t('recoveryTitle')}
        </h2>
        <p className="text-sm text-text-secondary">{t('recoveryIntro')}</p>
        <Button type="button" variant="outline" disabled={busy} onClick={onRegenerate}>
          {t('regenerate')}
        </Button>
      </section>
    </section>
  );
}
