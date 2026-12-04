import { getTranslations } from 'next-intl/server';
import { EmailUnsubscribe } from '@/components/notifications/email-unsubscribe';
import { AuthHeading, authMetadata, resolveAuthPage, type AuthPageProps } from '../auth-page';

export const generateMetadata = authMetadata('unsubscribe');

/**
 * `/{locale}/auth/unsubscribe#token=…` — opened from a notification email's footer (backlog
 * P8-06, ADR-0072). No sign-in. The server never sees the token (URL fragment); the client
 * component reads it, shows what will stop and unsubscribes only on the user's click.
 */
export default async function UnsubscribePage(props: AuthPageProps) {
  await resolveAuthPage(props);
  const t = await getTranslations('auth.unsubscribe');
  return (
    <>
      <AuthHeading title={t('title')} description={t('description')} />
      <EmailUnsubscribe />
    </>
  );
}
