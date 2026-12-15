import { getTranslations } from 'next-intl/server';
import {
  AuditChainCheck,
  SecurityEventsList,
  SecurityOverview,
} from '@/components/security-monitoring';

export async function generateMetadata() {
  const t = await getTranslations('monitoring');
  return { title: t('title') };
}

export default function MonitoringPage() {
  return (
    <div className="space-y-12">
      <SecurityOverview />
      <AuditChainCheck />
      <SecurityEventsList />
    </div>
  );
}
