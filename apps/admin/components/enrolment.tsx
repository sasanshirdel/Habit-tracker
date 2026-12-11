'use client';

import { Alert, Button, Input, Label, PasswordInput } from '@habit/ui';
import { PASSWORD_MIN_LENGTH } from '@habit/shared-validation';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type { EnrolmentComplete, EnrolmentStart } from '@/lib/api/types';
import { Link } from '@/lib/i18n/navigation';
import { ErrorAlert } from './error-text';
import { RecoveryCodes } from './recovery-codes';

/** Reads `#token=…` from the URL fragment (never sent to a server or in a Referer). */
export function tokenFromHash(hash: string): string {
  const value = new URLSearchParams(hash.replace(/^#/, '')).get('token') ?? '';
  return /^[A-Za-z0-9_-]{16,128}$/.test(value) ? value : '';
}

/**
 * Enrolment with a single-use token (P10-02 owner bootstrap, P10-04 invitations; ADR-0085): the
 * admin chooses a password (`POST /admin/enrolment/start`), adds the TOTP secret to an
 * authenticator app, confirms a code (`POST /admin/enrolment/complete`) and keeps the recovery
 * codes. The token comes from the link's fragment (then removed from the address bar) or is pasted.
 */
export function Enrolment() {
  const t = useTranslations('enrol');
  const tc = useTranslations('common');
  const [token, setToken] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [start, setStart] = useState<EnrolmentStart | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<readonly string[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [mismatch, setMismatch] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const fromHash = tokenFromHash(window.location.hash);
    if (!fromHash) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the fragment is only readable here
    setToken(fromHash);
    window.history.replaceState(null, '', window.location.pathname);
  }, []);

  async function onStart(event: FormEvent) {
    event.preventDefault();
    if (password !== confirm) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    setBusy(true);
    setError(null);
    try {
      setStart(await adminApi.post<EnrolmentStart>('/admin/enrolment/start', { token, password }));
      setPassword('');
      setConfirm('');
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function onComplete(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const done = await adminApi.post<EnrolmentComplete>('/admin/enrolment/complete', {
        token,
        code: code.trim(),
      });
      setCodes(done.recoveryCodes);
      setToken('');
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  if (codes) {
    return (
      <section className="space-y-6">
        <h1 className="text-2xl font-semibold">{t('doneTitle')}</h1>
        <RecoveryCodes codes={codes} />
        <Link href="/sign-in" className="text-accent underline-offset-4 hover:underline">
          {t('toSignIn')}
        </Link>
      </section>
    );
  }

  if (start) {
    return (
      <section className="space-y-6">
        <header className="space-y-1">
          <h1 className="text-2xl font-semibold">{t('totpTitle')}</h1>
          <p className="text-sm text-text-secondary">{t('totpIntro')}</p>
        </header>
        <dl className="space-y-3 text-sm">
          <div>
            <dt className="font-medium">{t('secret')}</dt>
            <dd dir="ltr" className="font-mono break-all" data-testid="totp-secret">
              {start.secret}
            </dd>
          </div>
          <div>
            <dt className="font-medium">{t('uri')}</dt>
            <dd dir="ltr" className="font-mono text-xs break-all">
              {start.otpauthUri}
            </dd>
          </div>
        </dl>
        <form onSubmit={onComplete} className="space-y-4" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor="enrol-code">{t('code')}</Label>
            <Input
              id="enrol-code"
              dir="ltr"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              required
            />
          </div>
          <ErrorAlert error={error} />
          <Button type="submit" className="w-full" disabled={busy || code.trim() === ''}>
            {t('complete')}
          </Button>
        </form>
      </section>
    );
  }

  return (
    <section className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <p className="text-sm text-text-secondary">{t('intro')}</p>
      </header>
      <form onSubmit={onStart} className="space-y-4" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="enrol-token">{t('token')}</Label>
          <Input
            id="enrol-token"
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(event) => setToken(event.target.value.trim())}
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="enrol-password">{t('password')}</Label>
          <PasswordInput
            id="enrol-password"
            autoComplete="new-password"
            toggleLabel={tc('showPassword')}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          <p className="text-xs text-text-secondary">
            {t('passwordHint', { min: PASSWORD_MIN_LENGTH })}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="enrol-confirm">{t('confirm')}</Label>
          <PasswordInput
            id="enrol-confirm"
            autoComplete="new-password"
            toggleLabel={tc('showPassword')}
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            required
          />
        </div>
        {mismatch ? <Alert tone="danger">{t('mismatch')}</Alert> : null}
        <ErrorAlert error={error} />
        <Button type="submit" className="w-full" disabled={busy || !token || !password}>
          {t('start')}
        </Button>
      </form>
    </section>
  );
}
