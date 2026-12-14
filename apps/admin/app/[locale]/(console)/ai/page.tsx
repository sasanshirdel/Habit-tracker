import { getTranslations } from 'next-intl/server';
import { AiConsole } from '@/components/ai-console';

export async function generateMetadata() {
  const t = await getTranslations('ai');
  return { title: t('title') };
}

export default function AiPage() {
  return <AiConsole />;
}
