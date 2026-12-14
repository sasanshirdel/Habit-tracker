import { getTranslations } from 'next-intl/server';
import { ContentAdmin } from '@/components/content-admin';

export async function generateMetadata() {
  const t = await getTranslations('content');
  return { title: t('title') };
}

export default function ContentPage() {
  return <ContentAdmin />;
}
