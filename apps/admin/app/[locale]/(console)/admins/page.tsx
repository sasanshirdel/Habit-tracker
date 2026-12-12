import { getTranslations } from 'next-intl/server';
import { Admins } from '@/components/admins';

export async function generateMetadata() {
  const t = await getTranslations('admins');
  return { title: t('title') };
}

export default function AdminsPage() {
  return <Admins />;
}
