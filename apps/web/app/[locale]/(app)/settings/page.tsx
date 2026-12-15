import {
  BellIcon,
  ChevronRightIcon,
  CreditCardIcon,
  DatabaseIcon,
  HeartPulseIcon,
  LifeBuoyIcon,
  MessagesSquareIcon,
  ShieldCheckIcon,
  SparklesIcon,
  SlidersHorizontalIcon,
  UserRoundIcon,
  WifiOffIcon,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ClearOfflineDataCard } from '@/components/offline/clear-offline-data-card';
import { InstallAppCard } from '@/components/pwa/install-app-card';
import { ModuleVisible } from '@/components/system/module-visible';
import { sectionMetadata } from '@/components/shell/section-page';
import { parseLocale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';

export const generateMetadata = sectionMetadata('settings');

type PageProps = { params: Promise<{ locale: string }> };

/** The settings pages that exist so far, in display order (ARCHITECTURE §7). */
const PAGES: readonly {
  key:
    | 'profile'
    | 'preferences'
    | 'notifications'
    | 'offline'
    | 'security'
    | 'privacy'
    | 'wellbeing'
    | 'ai'
    | 'billing'
    | 'help'
    | 'support';
  icon: LucideIcon;
  /** Defaults to `/settings/{key}`. */
  href?: string;
}[] = [
  { key: 'profile', icon: UserRoundIcon },
  { key: 'preferences', icon: SlidersHorizontalIcon },
  { key: 'notifications', icon: BellIcon },
  { key: 'offline', icon: WifiOffIcon },
  { key: 'security', icon: ShieldCheckIcon },
  { key: 'privacy', icon: DatabaseIcon },
  { key: 'wellbeing', icon: HeartPulseIcon },
  { key: 'ai', icon: SparklesIcon },
  // P9-08 part 2 (ADR-0100): plan, checkout, payment history, cancel / resume.
  { key: 'billing', icon: CreditCardIcon },
  // P10-10 (ADR-0097): help articles and FAQ published by admins live on their own page.
  { key: 'help', icon: LifeBuoyIcon, href: '/help' },
  // P10-11 (ADR-0098): support tickets to the support team live on their own page.
  { key: 'support', icon: MessagesSquareIcon, href: '/support' },
];

/** Settings pages that belong to an optional module (hidden while it is switched off). */
const PAGE_MODULES: Partial<Record<(typeof PAGES)[number]['key'], 'ai_coach' | 'wellbeing'>> = {
  ai: 'ai_coach',
  wellbeing: 'wellbeing',
};

/**
 * `/{locale}/settings` — the list of settings pages: Profile and Preferences (P2-07), Sessions and
 * security (P2-08), Your data — export and account deletion (P2-10, `/settings/privacy`); Wellbeing — the opt-in to
 * mood, energy and stress check-ins (P5-05, `/settings/wellbeing`); AI coach — opt-in, data
 * sources and "what the coach sees" (P7-03, `/settings/ai`);
 * Install the app — the PWA install entry (P8-01, client-only, hidden when installed);
 * Offline data — what the device keeps and a button to clear it (P8-02, client-only);
 * Notifications — categories, channels and quiet hours (P8-04, `/settings/notifications`);
 * Offline and devices — help on offline use, sync, device data and platform limits (P8-08,
 * `/settings/offline`);
 * Help — articles and FAQ published by admins (P10-10, `/help`);
 * Support — tickets to the support team (P10-11, `/support`);
 * Plan and billing — plan, checkout, payments, cancel / resume (P9-08, `/settings/billing`);
 * the rest are added by the features that own them
 * (ARCHITECTURE §7). Static: no user data in the server HTML (ADR-0020).
 */
export default async function SettingsPage({ params }: PageProps) {
  const locale = parseLocale((await params).locale);
  if (!locale) notFound();
  setRequestLocale(locale);
  const [tNav, t] = await Promise.all([getTranslations('nav'), getTranslations('settings')]);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold text-text-primary md:text-3xl">{tNav('settings')}</h1>
      <ul className="flex flex-col gap-3" data-settings-pages="">
        {PAGES.map(({ key, icon: Icon, href }) => {
          const item = (
            <li key={key}>
              <Link
                href={href ?? `/settings/${key}`}
                className="flex items-center gap-4 rounded-lg border border-border bg-surface p-4 outline-none hover:bg-surface-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50"
              >
                <Icon aria-hidden="true" className="size-6 shrink-0 text-text-secondary" />
                <span className="flex grow flex-col gap-1">
                  <span className="font-medium text-text-primary">{t(`${key}.title`)}</span>
                  <span className="text-sm text-text-secondary">{t(`${key}.summary`)}</span>
                </span>
                <ChevronRightIcon
                  aria-hidden="true"
                  className="size-5 shrink-0 text-text-secondary rtl:-scale-x-100"
                />
              </Link>
            </li>
          );
          // P10-12 (ADR-0091): an optional module's settings hide while it is switched off.
          const pageModule = PAGE_MODULES[key];
          return pageModule ? (
            <ModuleVisible key={key} module={pageModule}>
              {item}
            </ModuleVisible>
          ) : (
            item
          );
        })}
      </ul>
      <InstallAppCard />
      <ClearOfflineDataCard />
      <p className="text-sm text-text-secondary">{t('more')}</p>
    </div>
  );
}
