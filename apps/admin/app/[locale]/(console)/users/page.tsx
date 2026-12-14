import { getTranslations } from 'next-intl/server';
import { UsersAdmin } from '@/components/users-admin';

export async function generateMetadata() {
  const t = await getTranslations('users');
  return { title: t('title') };
}

export default function UsersPage() {
  return <UsersAdmin />;
}
