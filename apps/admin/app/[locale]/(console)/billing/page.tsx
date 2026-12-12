import { getTranslations } from 'next-intl/server';
import { BillingAdmin } from '@/components/billing-admin';

export async function generateMetadata() {
  const t = await getTranslations('billing');
  return { title: t('title') };
}

export default function BillingPage() {
  return <BillingAdmin />;
}
