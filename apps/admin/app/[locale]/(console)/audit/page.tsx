import { getTranslations } from 'next-intl/server';
import { AuditLog } from '@/components/audit-log';

export async function generateMetadata() {
  const t = await getTranslations('audit');
  return { title: t('title') };
}

export default function AuditPage() {
  return <AuditLog />;
}
