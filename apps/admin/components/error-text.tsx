'use client';

import { Alert } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { errorMessageKey } from '@/lib/api/errors';

/** A failed request as a localized alert (API error codes, ADR-0009). */
export function ErrorAlert({ error }: { error: unknown }) {
  const t = useTranslations();
  if (!error) return null;
  return <Alert tone="danger">{t(errorMessageKey(error))}</Alert>;
}
