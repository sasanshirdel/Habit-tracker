'use client';

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from '@habit/ui';
import { useTranslations } from 'next-intl';
import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import { isApiError } from '@/lib/api/errors';
import type { MfaStatus, StepUpResponse } from '@/lib/api/types';
import { passkeysSupported } from '@/lib/webauthn/webauthn';
import { ErrorAlert } from './error-text';
import { passkeyAssertion } from './passkey-verify';
import { useSession } from './session-provider';

type WithStepUp = <T>(action: () => Promise<T>) => Promise<T>;

const StepUpContext = createContext<WithStepUp | null>(null);

/** Thrown when the admin closes the step-up prompt instead of verifying. */
export class StepUpCancelled extends Error {
  override readonly name = 'StepUpCancelled';
}

/**
 * Runs `action`; when the API answers 403 `ADMIN_STEP_UP_REQUIRED` (ADR-0086), asks for a fresh
 * second factor (TOTP code or passkey; recovery codes are refused for step-up) and runs `action`
 * once more. Pure control flow, so it is unit-tested without React.
 */
export async function runWithStepUp<T>(
  action: () => Promise<T>,
  prompt: () => Promise<boolean>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!isApiError(error) || error.code !== 'ADMIN_STEP_UP_REQUIRED') throw error;
    if (!(await prompt())) throw new StepUpCancelled('Step-up cancelled.');
    return action();
  }
}

export function StepUpProvider({ children }: { children: ReactNode }) {
  const t = useTranslations('stepUp');
  const tc = useTranslations('common');
  const { refresh } = useSession();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [passkeys, setPasskeys] = useState(false);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const finish = useCallback((ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOpen(false);
    setCode('');
    setError(null);
  }, []);

  const prompt = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        resolver.current = resolve;
        setOpen(true);
        adminApi
          .get<MfaStatus>('/admin/mfa')
          .then((status) =>
            setPasskeys(
              status.passkeys.available && status.passkeys.count > 0 && passkeysSupported(),
            ),
          )
          .catch(() => setPasskeys(false));
      }),
    [],
  );

  const withStepUp = useCallback<WithStepUp>((action) => runWithStepUp(action, prompt), [prompt]);

  async function verify(body: unknown) {
    setBusy(true);
    setError(null);
    try {
      await adminApi.post<StepUpResponse>('/admin/auth/step-up', body);
      await refresh();
      finish(true);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    await verify({ code: code.trim() });
  }

  async function withPasskey() {
    setBusy(true);
    setError(null);
    try {
      const response = await passkeyAssertion('step_up');
      await verify({ method: 'passkey', response });
    } catch (caught) {
      setError(caught);
      setBusy(false);
    }
  }

  return (
    <StepUpContext.Provider value={useMemo(() => withStepUp, [withStepUp])}>
      {children}
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : finish(false))}>
        <DialogContent closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('description')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={onSubmit} className="space-y-3" noValidate>
            <div className="space-y-1.5">
              <Label htmlFor="step-up-code">{t('code')}</Label>
              <Input
                id="step-up-code"
                dir="ltr"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                required
              />
            </div>
            <ErrorAlert error={error} />
            <DialogFooter>
              {passkeys ? (
                <Button type="button" variant="outline" disabled={busy} onClick={withPasskey}>
                  {t('passkey')}
                </Button>
              ) : null}
              <Button type="submit" disabled={busy || code.trim() === ''}>
                {t('verify')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </StepUpContext.Provider>
  );
}

export function useStepUp(): WithStepUp {
  const value = useContext(StepUpContext);
  if (!value) throw new Error('useStepUp outside <StepUpProvider>');
  return value;
}
