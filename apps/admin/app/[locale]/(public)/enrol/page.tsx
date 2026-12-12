import { getTranslations } from 'next-intl/server';
import { Enrolment } from '@/components/enrolment';

export async function generateMetadata() {
  const t = await getTranslations('enrol');
  return { title: t('title') };
}

export default function EnrolPage() {
  return <Enrolment />;
}
