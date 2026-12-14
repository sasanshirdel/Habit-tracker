import { getTranslations } from 'next-intl/server';
import { SystemErrorsView, SystemJobs } from '@/components/system-operations';
import { SystemSettings } from '@/components/system-settings';

export async function generateMetadata() {
  const t = await getTranslations('system');
  return { title: t('title') };
}

export default function SystemPage() {
  return (
    <div className="space-y-12">
      <SystemSettings />
      <SystemJobs />
      <SystemErrorsView />
    </div>
  );
}
