import { THEME_COOKIE, parseThemePreference } from '@habit/ui';
import { getTranslations } from 'next-intl/server';
import { cookies } from 'next/headers';
import type { ReactNode } from 'react';
import { AccountMenu } from '@/components/auth/account-menu';
import { QuickCapture, QuickCaptureHeader } from '@/components/capture/quick-capture';
import { NotificationBell } from '@/components/notifications/notification-bell';
import { SyncStatus } from '@/components/offline/sync-status';
import { ModuleVisible } from '@/components/system/module-visible';
import { ThemeSwitcher } from '@/components/theme-switcher';
import { Brand } from './brand';
import { LanguageSwitcher } from './language-switcher';
import { MobileNav } from './mobile-nav';
import { RouteFocus } from './route-focus';
import { SidebarNav } from './sidebar-nav';
import { SkipLink } from './skip-link';

export const MAIN_ID = 'main';

/**
 * The application shell (backlog P1-11, ARCHITECTURE §7): skip link, primary navigation (sidebar
 * from `md`, bottom bar below), a banner with the language and theme switchers, and the `main`
 * region pages render into. Landmarks: `banner`, `navigation` (labelled), `main`.
 *
 * Quick capture (P5-04, ADR-0052): a header button and inbox link from `md`, a floating button
 * above the phone bottom bar (the phone `main` keeps extra bottom padding so it never covers the
 * end of a page) and the global shortcut, all signed-in only.
 *
 * Notifications (P8-04, ADR-0070): a bell with the unread count links to the notification centre.
 *
 * The chrome shows navigation only; the account menu (P2-09) appears once the session is known, and
 * the `(app)` layout's `AuthGate` holds page content back until then (ADR-0020). The API is the
 * authority (deny by default since P2-03). Nothing here pretends to authorize.
 */
export async function AppShell({ children }: { children: ReactNode }) {
  const [t, tTheme, cookieStore] = await Promise.all([
    getTranslations('shell'),
    getTranslations('theme'),
    cookies(),
  ]);

  return (
    <>
      <SkipLink targetId={MAIN_ID} label={t('skipToContent')} />
      <div className="flex min-h-dvh">
        <SidebarNav />
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-border bg-background/95 px-4 backdrop-blur md:px-8">
            <Brand className="md:hidden" compact />
            <div className="ms-auto flex items-center gap-2">
              <SyncStatus />
              <ModuleVisible module="captures">
                <QuickCaptureHeader />
              </ModuleVisible>
              <LanguageSwitcher />
              <ThemeSwitcher
                syncWithAccount
                initial={parseThemePreference(cookieStore.get(THEME_COOKIE)?.value)}
                labels={{
                  label: tTheme('label'),
                  dark: tTheme('dark'),
                  light: tTheme('light'),
                  system: tTheme('system'),
                }}
              />
              <NotificationBell />
              <AccountMenu />
            </div>
          </header>
          <main
            id={MAIN_ID}
            tabIndex={-1}
            className="mx-auto w-full max-w-5xl flex-1 px-4 pt-6 pb-[calc(9rem+env(safe-area-inset-bottom))] outline-none md:px-8 md:pb-8"
          >
            {children}
          </main>
        </div>
      </div>
      <MobileNav />
      <ModuleVisible module="captures">
        <QuickCapture />
      </ModuleVisible>
      <RouteFocus targetId={MAIN_ID} />
    </>
  );
}
