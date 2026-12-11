import type { ReactNode } from 'react';
import { LocaleSwitcher } from '@/components/locale-switcher';

/** Signed-out pages (sign-in, enrolment): a narrow centred column. */
export default function PublicLayout({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-6 p-6">
      <div className="flex justify-end">
        <LocaleSwitcher />
      </div>
      {children}
    </main>
  );
}
