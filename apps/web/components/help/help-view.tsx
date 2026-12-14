'use client';

import type { HelpContentItem } from '@habit/shared-types';
import { EmptyState, Skeleton } from '@habit/ui';
import { LifeBuoyIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { QueryError } from '@/components/status/query-error';
import type { Locale } from '@/lib/i18n/config';
import { useHelpContent } from '@/lib/help/queries';
import { ContentBlocks } from './content-blocks';

/**
 * Help (backlog P10-10 part 1, ADR-0097) on `/{locale}/help`: the published help articles, then
 * the FAQ, in the page's language, as admins wrote and published them. Bodies are plain text
 * rendered as React text nodes (paragraphs, lists, bold) — never HTML. FAQ answers fold under
 * their question (`<details>`, keyboard- and screen-reader-friendly without script).
 */
export function HelpView() {
  const t = useTranslations('help');
  const locale = useLocale() as Locale;
  const help = useHelpContent(locale);

  if (help.isPending) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }
  if (help.isError) {
    return <QueryError error={help.error} onRetry={() => void help.refetch()} />;
  }

  const articles = help.data.items.filter((item) => item.kind === 'help_article');
  const faq = help.data.items.filter((item) => item.kind === 'faq');

  if (articles.length === 0 && faq.length === 0) {
    return (
      <EmptyState
        icon={<LifeBuoyIcon />}
        title={t('emptyTitle')}
        description={t('emptyDescription')}
      />
    );
  }

  return (
    <div className="flex flex-col gap-8" data-help-view="">
      {articles.length > 0 ? (
        <section className="flex flex-col gap-4" aria-labelledby="help-articles-heading">
          <h2 id="help-articles-heading" className="text-lg font-semibold text-text-primary">
            {t('articles')}
          </h2>
          {articles.map((item) => (
            <Article key={item.slug} item={item} />
          ))}
        </section>
      ) : null}
      {faq.length > 0 ? (
        <section className="flex flex-col gap-3" aria-labelledby="help-faq-heading">
          <h2 id="help-faq-heading" className="text-lg font-semibold text-text-primary">
            {t('faq')}
          </h2>
          <div className="flex flex-col gap-2">
            {faq.map((item) => (
              <details
                key={item.slug}
                id={item.slug}
                className="group rounded-lg border border-border bg-surface p-4"
              >
                <summary className="cursor-pointer font-medium text-text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50">
                  {item.title}
                </summary>
                <div className="pt-3">
                  <ContentBlocks body={item.body} />
                </div>
              </details>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

function Article({ item }: { item: HelpContentItem }) {
  return (
    <article
      id={item.slug}
      className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4"
      aria-labelledby={`help-${item.slug}`}
    >
      <h3 id={`help-${item.slug}`} className="font-semibold text-text-primary">
        {item.title}
      </h3>
      <ContentBlocks body={item.body} />
    </article>
  );
}
