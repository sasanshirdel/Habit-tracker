'use client';

import type { NotificationCategory } from '@habit/shared-types';
import { Alert, Button, Skeleton } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useAuthErrorMessage } from '@/components/auth/auth-messages';
import { isApiError } from '@/lib/api/errors';
import { removeHashFromAddressBar } from '@/lib/auth/verification';
import { Link } from '@/lib/i18n/navigation';
import {
  checkUnsubscribe,
  confirmUnsubscribe,
  unsubscribeTokenFromHash,
} from '@/lib/notifications/unsubscribe';

type Step =
  | { step: 'reading' }
  | { step: 'ready'; token: string; category: NotificationCategory }
  | { step: 'done'; category: NotificationCategory }
  | { step: 'invalid' };

/**
 * The page an emailed unsubscribe link opens (backlog P8-06, ADR-0072): reads the token from the
 * fragment once, asks the API which category it stops (`GET`, changes nothing), and unsubscribes
 * only when the user presses the button (`POST`). Any bad link → one "doesn't work" message with
 * the way to the notification settings. The result heading receives focus.
 */
export function EmailUnsubscribe() {
  const t = useTranslations('auth.unsubscribe');
  const tCat = useTranslations('notifications.categories');
  const errorMessage = useAuthErrorMessage();
  const [state, setState] = useState<Step>({ step: 'reading' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const token = useRef<string | null | undefined>(undefined);
  const resultHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let cancelled = false;
    if (token.current === undefined) {
      token.current = unsubscribeTokenFromHash(window.location.hash);
      removeHashFromAddressBar();
    }
    const current = token.current;
    if (!current) {
      setState({ step: 'invalid' });
      return;
    }
    checkUnsubscribe(current).then(
      (result) => {
        if (!cancelled) setState({ step: 'ready', token: current, category: result.category });
      },
      (caught: unknown) => {
        if (cancelled) return;
        if (isApiError(caught) && caught.code === 'INVALID_TOKEN') setState({ step: 'invalid' });
        else setError(errorMessage(caught));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [errorMessage]);

  useEffect(() => {
    if (state.step === 'done' || state.step === 'invalid') resultHeading.current?.focus();
  }, [state.step]);

  async function onConfirm() {
    if (busy || state.step !== 'ready') return;
    setBusy(true);
    setError(null);
    try {
      const result = await confirmUnsubscribe(state.token);
      token.current = null;
      setState({ step: 'done', category: result.category });
    } catch (caught) {
      if (isApiError(caught) && caught.code === 'INVALID_TOKEN') {
        token.current = null;
        setState({ step: 'invalid' });
      } else {
        setError(errorMessage(caught));
      }
    } finally {
      setBusy(false);
    }
  }

  const manage = (
    <Button asChild size="lg" variant={state.step === 'ready' ? 'secondary' : 'primary'}>
      <Link href="/settings/notifications" data-unsubscribe-manage="">
        {t('manage')}
      </Link>
    </Button>
  );

  if (state.step === 'reading') {
    return (
      <div data-unsubscribe-step="reading" aria-busy={!error} className="flex flex-col gap-4">
        {error ? (
          <Alert tone="danger">{error}</Alert>
        ) : (
          <p role="status" className="sr-only">
            {t('reading')}
          </p>
        )}
        <Skeleton className="h-11 w-full" />
      </div>
    );
  }

  if (state.step === 'done' || state.step === 'invalid') {
    const done = state.step === 'done';
    return (
      <div data-unsubscribe-step={state.step} className="flex flex-col gap-4">
        <h2
          ref={resultHeading}
          tabIndex={-1}
          className="text-xl font-semibold text-text-primary outline-none"
        >
          {done ? t('doneTitle') : t('invalidTitle')}
        </h2>
        <p className="text-text-secondary">
          {state.step === 'done'
            ? t('doneBody', { category: tCat(state.category) })
            : t('invalidBody')}
        </p>
        {manage}
      </div>
    );
  }

  return (
    <div data-unsubscribe-step="ready" aria-busy={busy} className="flex flex-col gap-5">
      <p className="text-text-primary">{t('question', { category: tCat(state.category) })}</p>
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <Button
        type="button"
        size="lg"
        aria-disabled={busy}
        onClick={() => void onConfirm()}
        data-unsubscribe-confirm=""
      >
        {busy ? t('confirming') : t('confirm')}
      </Button>
      {manage}
    </div>
  );
}
