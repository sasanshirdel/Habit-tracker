import { getTranslations } from 'next-intl/server';
import { SignIn } from '@/components/sign-in';

export async function generateMetadata() {
  const t = await getTranslations('signIn');
  return { title: t('title') };
}

export default function SignInPage() {
  return <SignIn />;
}
