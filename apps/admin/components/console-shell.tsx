'use client';

import { Alert, Button, Skeleton } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { Link, usePathname, useRouter } from '@/lib/i18n/navigation';
import { roleKey } from '@/lib/auth/roles';
import { canOpen, visibleNavItems } from '@/lib/navigation/nav';
import { LocaleSwitcher } from './locale-switcher';
import { useSession } from './session-provider';
import { StepUpProvider } from './step-up-provider';

/**
 * The console frame (P10-06): only an MFA-complete session gets past it (anything else goes to
 * sign-in); the navigation lists only what the role's permissions open; a page the role cannot
 * open shows "no access" instead of its content. UX only — the API decides every request.
 */
export function ConsoleShell({ children }: { children: ReactNode }) {
  const t = useTranslations('shell');
  const tn = useTranslations('nav');
  const tr = useTranslations('roles');
  const { status, session, signOut, refresh } = useSession();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (status === 'signed-out' || status === 'mfa-pending') router.replace('/sign-in');
  }, [status, router]);

  if (status === 'error') {
    return (
      <main className="mx-auto max-w-md space-y-4 p-6">
        <Alert tone="danger">{t('loadFailed')}</Alert>
        <Button type="button" onClick={() => void refresh()}>
          {t('retry')}
        </Button>
      </main>
    );
  }
  if (status !== 'signed-in' || !session?.admin) {
    return (
      <main className="mx-auto max-w-md p-6" aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-10 w-full" />
      </main>
    );
  }

  const items = visibleNavItems(session.permissions);
  const allowed = canOpen(pathname, session.permissions);

  return (
    <StepUpProvider>
      <div className="flex min-h-dvh flex-col md:flex-row">
        <aside className="border-b border-border bg-surface p-4 md:w-60 md:border-e md:border-b-0">
          <p className="mb-4 text-sm font-semibold">{t('brand')}</p>
          <nav aria-label={t('navLabel')}>
            <ul className="flex flex-wrap gap-2 md:flex-col">
              {items.map((item) => {
                const current =
                  item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
                return (
                  <li key={item.key}>
                    <Link
                      href={item.href}
                      aria-current={current ? 'page' : undefined}
                      className="block rounded-md px-3 py-2 text-sm hover:bg-surface-secondary aria-[current=page]:bg-surface-secondary aria-[current=page]:font-semibold"
                    >
                      {tn(item.key)}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        </aside>
        <div className="flex flex-1 flex-col">
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-6 py-3">
            <p className="text-sm text-text-secondary">
              <span dir="ltr">{session.admin.email}</span>
              {' · '}
              {tr(roleKey(session.admin.role))}
            </p>
            <div className="flex items-center gap-4">
              <LocaleSwitcher />
              <Button type="button" variant="outline" size="sm" onClick={() => void signOut()}>
                {t('signOut')}
              </Button>
            </div>
          </header>
          <main className="flex-1 p-6">
            {allowed ? children : <Alert tone="danger">{t('noAccess')}</Alert>}
          </main>
        </div>
      </div>
    </StepUpProvider>
  );
}
