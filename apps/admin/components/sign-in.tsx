'use client';

import { Alert, Button, Input, Label, PasswordInput } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type { LoginResponse, MfaCompleted, MfaStatus } from '@/lib/api/types';
import { useRouter } from '@/lib/i18n/navigation';
import { passkeysSupported } from '@/lib/webauthn/webauthn';
import { ErrorAlert } from './error-text';
import { passkeyAssertion } from './passkey-verify';
import { useSession } from './session-provider';

type Method = 'totp' | 'recovery_code';

/**
 * Admin sign-in (P10-06): email + password (`POST /admin/auth/login`), then the second factor
 * (`POST /admin/mfa/verify`) with an authenticator code, a passkey, or a recovery code. Completing
 * MFA rotates the session (ADR-0084); the console then reads the session and opens the overview.
 */
export function SignIn() {
  const t = useTranslations('signIn');
  const tc = useTranslations('common');
  const router = useRouter();
  const { status, refresh, signOut } = useSession();
  const [step, setStep] = useState<'credentials' | 'mfa'>('credentials');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [method, setMethod] = useState<Method>('totp');
  const [mfa, setMfa] = useState<MfaStatus | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (status === 'signed-in') router.replace('/');
  }, [status, router]);

  useEffect(() => {
    // A password-only session from an earlier visit (5-minute window): continue at the factor.
    if (status !== 'mfa-pending' || step === 'mfa') return;
    let active = true;
    adminApi
      .get<MfaStatus>('/admin/mfa')
      .then((next) => {
        if (!active) return;
        setMfa(next);
        setStep('mfa');
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [status, step]);

  async function onCredentials(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await adminApi.post<LoginResponse>('/admin/auth/login', { email, password });
      setPassword('');
      setMfa(await adminApi.get<MfaStatus>('/admin/mfa'));
      setStep('mfa');
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function completed() {
    if ((await refresh()) === 'signed-in') router.replace('/');
  }

  async function onCode(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await adminApi.post<MfaCompleted>('/admin/mfa/verify', { method, code: code.trim() });
      setCode('');
      await completed();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function onPasskey() {
    setBusy(true);
    setError(null);
    try {
      const response = await passkeyAssertion('sign_in');
      await adminApi.post<MfaCompleted>('/admin/mfa/verify', { method: 'passkey', response });
      await completed();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function startOver() {
    await signOut().catch(() => undefined);
    setStep('credentials');
    setMfa(null);
    setError(null);
  }

  if (step === 'credentials') {
    return (
      <section className="space-y-6">
        <header className="space-y-1">
          <h1 className="text-2xl font-semibold">{t('title')}</h1>
          <p className="text-sm text-text-secondary">{t('intro')}</p>
        </header>
        <form onSubmit={onCredentials} className="space-y-4" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor="admin-email">{t('email')}</Label>
            <Input
              id="admin-email"
              type="email"
              dir="ltr"
              autoComplete="username"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="admin-password">{t('password')}</Label>
            <PasswordInput
              id="admin-password"
              autoComplete="current-password"
              toggleLabel={tc('showPassword')}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
          </div>
          <ErrorAlert error={error} />
          <Button type="submit" className="w-full" disabled={busy || !email || !password}>
            {t('submit')}
          </Button>
        </form>
      </section>
    );
  }

  const canPasskey =
    !!mfa && mfa.passkeys.available && mfa.passkeys.count > 0 && passkeysSupported();
  return (
    <section className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('mfaTitle')}</h1>
        <p className="text-sm text-text-secondary">{t('mfaIntro')}</p>
      </header>
      {mfa?.enrolmentRequired ? (
        <Alert tone="info">{t('enrolmentRequired')}</Alert>
      ) : (
        <>
          {canPasskey ? (
            <Button type="button" className="w-full" disabled={busy} onClick={onPasskey}>
              {t('usePasskey')}
            </Button>
          ) : null}
          <form onSubmit={onCode} className="space-y-4" noValidate>
            <fieldset className="flex flex-wrap gap-4 text-sm">
              <legend className="sr-only">{t('methodLegend')}</legend>
              {(['totp', 'recovery_code'] as const).map((value) => (
                <label key={value} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="mfa-method"
                    value={value}
                    checked={method === value}
                    onChange={() => setMethod(value)}
                  />
                  {t(value === 'totp' ? 'methodTotp' : 'methodRecovery')}
                </label>
              ))}
            </fieldset>
            <div className="space-y-1.5">
              <Label htmlFor="admin-code">
                {t(method === 'totp' ? 'totpLabel' : 'recoveryLabel')}
              </Label>
              <Input
                id="admin-code"
                dir="ltr"
                inputMode={method === 'totp' ? 'numeric' : 'text'}
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                required
              />
            </div>
            <ErrorAlert error={error} />
            <Button type="submit" className="w-full" disabled={busy || code.trim() === ''}>
              {t('verify')}
            </Button>
          </form>
        </>
      )}
      <Button type="button" variant="link" onClick={startOver}>
        {t('startOver')}
      </Button>
    </section>
  );
}
