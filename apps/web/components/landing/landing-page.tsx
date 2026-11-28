import type { ThemePreference } from '@habit/ui';
import {
  ArrowDown,
  ArrowUpRight,
  ChartLine,
  Download,
  ListChecks,
  MonitorSmartphone,
  NotebookPen,
  Sparkles,
  Target,
  Timer,
  Trash2,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { CSSProperties, ReactNode } from 'react';
import { geist, instrumentSerif } from '@/app/fonts/landing';
import { ThemeSwitcher } from '@/components/theme-switcher';
import type { Locale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';
import { HeroScene } from './hero-scene';
import { LandingMotion } from './landing-motion';
import { BilingualMock, ConsistencyMock, RecordMock, ScheduleMock } from './mockups';
import './landing.css';

/** The id of the main landmark — the skip link's target. */
export const LANDING_MAIN_ID = 'lp-main';

const em = (chunks: ReactNode) => <em className="lp-em">{chunks}</em>;

function BrandMark() {
  // Original mark: three calendar tiles rising — not derived from any other product's logo.
  return (
    <svg className="lp-brand__mark" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="2" y="13" width="6" height="9" rx="1.5" className="lp-brand__tile" />
      <rect x="9" y="8" width="6" height="14" rx="1.5" className="lp-brand__tile" />
      <rect
        x="16"
        y="2"
        width="6"
        height="20"
        rx="1.5"
        className="lp-brand__tile lp-brand__tile--gold"
      />
    </svg>
  );
}

function SectionHeading({
  number,
  kicker,
  title,
  id,
}: {
  number: string;
  kicker: string;
  title: ReactNode;
  id: string;
}) {
  return (
    <header className="lp-section__head" data-reveal="">
      <p className="lp-kicker">
        <span className="lp-kicker__number">{number}</span>
        <span className="lp-kicker__rule" aria-hidden="true" />
        {kicker}
      </p>
      <h2 className="lp-h2" id={id}>
        {title}
      </h2>
    </header>
  );
}

function Points({ items }: { items: string[] }) {
  return (
    <ul className="lp-points">
      {items.map((item, i) => (
        <li key={i} data-reveal="" style={{ '--reveal-i': i + 1 } as CSSProperties}>
          {item}
        </li>
      ))}
    </ul>
  );
}

type FeatureKey = 'record' | 'consistency' | 'schedule' | 'bilingual';

function FeatureSection({
  feature,
  number,
  mock,
  flip = false,
  extra,
}: {
  feature: FeatureKey;
  number: string;
  mock: ReactNode;
  flip?: boolean;
  extra?: ReactNode;
}) {
  const t = useTranslations(`home.${feature}`);
  const headingId = `lp-${feature}-title`;
  return (
    <section
      className={`lp-section lp-feature${flip ? ' lp-feature--flip' : ''}`}
      aria-labelledby={headingId}
      id={`lp-${feature}`}
    >
      <div className="lp-container lp-feature__grid">
        <div className="lp-feature__text">
          <SectionHeading
            number={number}
            kicker={t('kicker')}
            title={t.rich('title', { em })}
            id={headingId}
          />
          <p className="lp-body" data-reveal="">
            {t('body')}
          </p>
          <Points items={t.raw('points') as string[]} />
          {extra}
        </div>
        <div className="lp-feature__art" data-parallax="-36" data-scroll-rise="">
          {mock}
        </div>
      </div>
    </section>
  );
}

const ROADMAP_ICONS = {
  goals: Target,
  tasks: ListChecks,
  focus: Timer,
  journal: NotebookPen,
  insights: ChartLine,
  coach: Sparkles,
} as const;

const PRIVACY_ICONS = { export: Download, delete: Trash2, sessions: MonitorSmartphone } as const;

const FAQ_KEYS = ['cost', 'ready', 'types', 'missed', 'persian', 'data'] as const;

export interface LandingPageProps {
  locale: Locale;
  theme: ThemePreference;
  /** "Today", rendered by the server for the bilingual section. */
  today: Date;
}

/**
 * The public landing page at `/{locale}` (ADR-0033). Server-rendered and complete without
 * JavaScript; the 3D hero (`HeroScene`), the motion layer (`LandingMotion`) and the theme menu are
 * the only client islands. Copy lives in the `home` message namespace (en + fa).
 */
export function LandingPage({ locale, theme, today }: LandingPageProps) {
  const t = useTranslations('home');
  const tShell = useTranslations('shell');
  const tLanguage = useTranslations('language');
  const tTheme = useTranslations('theme');
  const other: Locale = locale === 'fa' ? 'en' : 'fa';
  const marquee = t.raw('marquee.items') as string[];

  return (
    <div
      id="landing"
      className={`lp ${geist.variable} ${instrumentSerif.variable}`}
      data-motion="off"
    >
      <a href={`#${LANDING_MAIN_ID}`} className="lp-skip">
        {tShell('skipToContent')}
      </a>

      <header className="lp-header" data-header="" data-scrolled="false">
        <div className="lp-container lp-header__inner">
          <Link href="/" className="lp-brand" aria-label={t('brandHome')}>
            <BrandMark />
            <span className="lp-brand__name">{tShell('brand')}</span>
          </Link>
          <nav aria-label={t('nav.label')} className="lp-header__nav">
            <a href="#lp-record">{t('nav.features')}</a>
            <a href="#lp-privacy">{t('nav.privacy')}</a>
            <a href="#lp-roadmap">{t('nav.roadmap')}</a>
            <a href="#lp-faq">{t('nav.faq')}</a>
          </nav>
          <div className="lp-header__actions">
            <nav aria-label={tLanguage('label')} className="lp-header__language">
              <Link
                href="/"
                locale={other}
                hrefLang={other}
                lang={other}
                className="lp-link lp-link--language"
              >
                {tLanguage('switchTo')}
              </Link>
            </nav>
            <div className="lp-header__theme">
              <ThemeSwitcher
                initial={theme}
                labels={{
                  label: tTheme('label'),
                  dark: tTheme('dark'),
                  light: tTheme('light'),
                  system: tTheme('system'),
                }}
              />
            </div>
            <Link href="/auth/sign-in" className="lp-link lp-header__signin">
              {t('signIn')}
            </Link>
            <Link href="/auth/sign-up" className="lp-btn lp-btn--outline lp-header__signup">
              {t('signUp')}
            </Link>
          </div>
        </div>
      </header>

      <main id={LANDING_MAIN_ID} tabIndex={-1} className="lp-main">
        <section className="lp-hero" data-hero="" aria-labelledby="lp-hero-title">
          <HeroScene mirror={locale === 'fa'} />
          <div className="lp-hero__shade" aria-hidden="true" />
          <div className="lp-hero__glow" aria-hidden="true" />
          <div className="lp-container lp-hero__inner">
            <div className="lp-hero__content">
              <p className="lp-eyebrow" data-reveal="">
                {t('eyebrow')}
              </p>
              <h1
                className="lp-h1"
                id="lp-hero-title"
                data-reveal=""
                style={{ '--reveal-i': 1 } as CSSProperties}
              >
                {t.rich('heading', { em })}
              </h1>
              <p className="lp-lead" data-reveal="" style={{ '--reveal-i': 2 } as CSSProperties}>
                {t('subheading')}
              </p>
              <div className="lp-cta" data-reveal="" style={{ '--reveal-i': 3 } as CSSProperties}>
                <Link href="/auth/sign-up" className="lp-btn lp-btn--gold" data-cta="sign-up">
                  {t('signUp')}
                  <ArrowUpRight aria-hidden="true" className="lp-btn__icon lp-flip-rtl" />
                </Link>
                <Link href="/auth/sign-in" className="lp-btn lp-btn--quiet" data-cta="sign-in">
                  {t('signIn')}
                </Link>
              </div>
              <p className="lp-note" data-reveal="" style={{ '--reveal-i': 4 } as CSSProperties}>
                <span className="lp-note__dot" aria-hidden="true" />
                {t('freeNote')}
                <a href="#lp-record" className="lp-note__link">
                  {t('explore')}
                  <ArrowDown aria-hidden="true" className="lp-btn__icon" />
                </a>
              </p>
            </div>
          </div>
        </section>

        <section className="lp-marquee" aria-label={t('marquee.label')}>
          <div className="lp-marquee__track">
            <ul className="lp-marquee__list">
              {marquee.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
            {/* The second copy only makes the loop seamless: hidden from assistive technology. */}
            <ul className="lp-marquee__list" aria-hidden="true" data-duplicate="">
              {marquee.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        </section>

        <FeatureSection feature="record" number="01" mock={<RecordMock />} />
        <FeatureSection feature="consistency" number="02" mock={<ConsistencyMock />} flip />
        <FeatureSection feature="schedule" number="03" mock={<ScheduleMock />} />
        <FeatureSection
          feature="bilingual"
          number="04"
          mock={<BilingualMock />}
          flip
          extra={
            <p className="lp-today" data-reveal="">
              <time dateTime={today.toISOString().slice(0, 10)}>{t('today', { date: today })}</time>
            </p>
          }
        />

        <section
          className="lp-section lp-privacy"
          id="lp-privacy"
          aria-labelledby="lp-privacy-title"
        >
          <div className="lp-container">
            <div className="lp-section__intro">
              <SectionHeading
                number="05"
                kicker={t('privacy.kicker')}
                title={t.rich('privacy.title', { em })}
                id="lp-privacy-title"
              />
              <p className="lp-body" data-reveal="">
                {t('privacy.body')}
              </p>
            </div>
            <ul className="lp-cards lp-cards--3">
              {(['export', 'delete', 'sessions'] as const).map((key, i) => {
                const Icon = PRIVACY_ICONS[key];
                return (
                  <li
                    key={key}
                    className="lp-card"
                    data-reveal=""
                    data-tilt=""
                    style={{ '--reveal-i': i } as CSSProperties}
                  >
                    <span className="lp-mock__shine" aria-hidden="true" />
                    <span className="lp-card__icon" aria-hidden="true">
                      <Icon />
                    </span>
                    <h3 className="lp-h3">{t(`privacy.items.${key}.title`)}</h3>
                    <p>{t(`privacy.items.${key}.body`)}</p>
                  </li>
                );
              })}
            </ul>
          </div>
        </section>

        <section
          className="lp-section lp-roadmap"
          id="lp-roadmap"
          aria-labelledby="lp-roadmap-title"
        >
          <div className="lp-container">
            <div className="lp-section__intro">
              <SectionHeading
                number="06"
                kicker={t('roadmap.kicker')}
                title={t.rich('roadmap.title', { em })}
                id="lp-roadmap-title"
              />
              <p className="lp-body" data-reveal="">
                {t('roadmap.body')}
              </p>
            </div>
            <ul className="lp-cards lp-cards--roadmap">
              {(Object.keys(ROADMAP_ICONS) as (keyof typeof ROADMAP_ICONS)[]).map((key, i) => {
                const Icon = ROADMAP_ICONS[key];
                return (
                  <li
                    key={key}
                    className="lp-card lp-card--soon"
                    data-reveal=""
                    style={{ '--reveal-i': i } as CSSProperties}
                  >
                    <span className="lp-card__icon" aria-hidden="true">
                      <Icon />
                    </span>
                    <span className="lp-soon">{t('roadmap.soon')}</span>
                    <h3 className="lp-h3">{t(`roadmap.items.${key}.title`)}</h3>
                    <p>{t(`roadmap.items.${key}.body`)}</p>
                  </li>
                );
              })}
            </ul>
          </div>
        </section>

        <section className="lp-section lp-faq" id="lp-faq" aria-labelledby="lp-faq-title">
          <div className="lp-container lp-faq__grid">
            <header className="lp-section__head" data-reveal="">
              <p className="lp-kicker">
                <span className="lp-kicker__number">07</span>
                <span className="lp-kicker__rule" aria-hidden="true" />
                {t('nav.faq')}
              </p>
              <h2 className="lp-h2" id="lp-faq-title">
                {t.rich('faq.title', { em })}
              </h2>
            </header>
            <div className="lp-faq__list">
              {FAQ_KEYS.map((key, i) => (
                <details
                  key={key}
                  className="lp-faq__item"
                  data-reveal=""
                  style={{ '--reveal-i': i } as CSSProperties}
                >
                  <summary>
                    <span>{t(`faq.items.${key}.q`)}</span>
                    <span className="lp-faq__toggle" aria-hidden="true" />
                  </summary>
                  <p>{t(`faq.items.${key}.a`)}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section className="lp-final" aria-labelledby="lp-final-title">
          <div className="lp-horizon" aria-hidden="true">
            <div className="lp-horizon__sun" />
            <div className="lp-horizon__plane" />
          </div>
          <div className="lp-container lp-final__inner" data-reveal="">
            <h2 className="lp-h2 lp-final__title" id="lp-final-title">
              {t.rich('final.title', { em })}
            </h2>
            <p className="lp-lead">{t('final.body')}</p>
            <div className="lp-cta lp-cta--center">
              <Link href="/auth/sign-up" className="lp-btn lp-btn--gold">
                {t('final.signUp')}
                <ArrowUpRight aria-hidden="true" className="lp-btn__icon lp-flip-rtl" />
              </Link>
              <Link href="/auth/sign-in" className="lp-btn lp-btn--quiet">
                {t('final.signIn')}
              </Link>
            </div>
          </div>
        </section>
      </main>

      <footer className="lp-footer">
        <div className="lp-container lp-footer__inner">
          <div className="lp-footer__brand">
            <span className="lp-brand" aria-hidden="true">
              <BrandMark />
              <span className="lp-brand__name">{tShell('brand')}</span>
            </span>
            <p>{t('footer.tagline')}</p>
          </div>
          <div className="lp-footer__meta">
            <span className="lp-soon">{t('footer.earlyAccess')}</span>
            <Link href="/status" className="lp-link">
              {t('footer.status')}
            </Link>
          </div>
        </div>
      </footer>

      <LandingMotion locale={locale} />
    </div>
  );
}
