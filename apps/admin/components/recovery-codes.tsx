'use client';

import { Alert } from '@habit/ui';
import { useTranslations } from 'next-intl';

/** Recovery codes shown once (after enrolment or regeneration). They are never shown again. */
export function RecoveryCodes({ codes }: { codes: readonly string[] }) {
  const t = useTranslations('recoveryCodes');
  return (
    <section aria-labelledby="recovery-codes-title" className="space-y-3">
      <h2 id="recovery-codes-title" className="text-lg font-semibold">
        {t('title')}
      </h2>
      <Alert tone="info">{t('once')}</Alert>
      <ul
        dir="ltr"
        className="grid grid-cols-2 gap-2 rounded-md border border-border bg-surface-secondary p-3 font-mono text-sm"
        data-testid="recovery-codes"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
    </section>
  );
}
