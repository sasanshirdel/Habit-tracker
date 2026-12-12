import { getTranslations } from 'next-intl/server';
import { Security } from '@/components/security';

export async function generateMetadata() {
  const t = await getTranslations('security');
  return { title: t('title') };
}

export default function SecurityPage() {
  return <Security />;
}
