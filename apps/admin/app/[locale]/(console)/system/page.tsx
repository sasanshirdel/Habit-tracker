import { getTranslations } from 'next-intl/server';
import { SystemSettings } from '@/components/system-settings';

export async function generateMetadata() {
  const t = await getTranslations('system');
  return { title: t('title') };
}

export default function SystemPage() {
  return <SystemSettings />;
}
