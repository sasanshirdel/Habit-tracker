import { getTranslations } from 'next-intl/server';
import { SupportAdmin } from '@/components/support-admin';

export async function generateMetadata() {
  const t = await getTranslations('support');
  return { title: t('title') };
}

export default function SupportPage() {
  return <SupportAdmin />;
}
