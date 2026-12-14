/**
 * Admin-editable help content as the customer API serves it (backlog P10-10 part 1, ADR-0097):
 * `GET /api/v1/help?locale=` answers the **published** version of every entry, in one language.
 * Drafts, archived versions and admin identities never appear here. Bodies use the strict text
 * format of `@habit/shared-validation` (`parseContentBlocks`): plain text, `- ` lists, `**bold**`.
 */
export const CONTENT_KINDS = ['faq', 'help_article'] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];

export interface HelpContentItem {
  kind: ContentKind;
  slug: string;
  title: string;
  body: string;
  /** The published version number (for caching / support references). */
  version: number;
  publishedAt: string;
}

export interface HelpContentResponse {
  locale: 'en' | 'fa';
  /** Ordered by kind (help articles, then FAQ), then sort order, then slug. */
  items: HelpContentItem[];
}
