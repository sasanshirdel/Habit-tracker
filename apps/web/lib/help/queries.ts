'use client';

import type { HelpContentResponse } from '@habit/shared-types';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import type { Locale } from '@/lib/i18n/config';

/**
 * Data layer of the Help page (backlog P10-10 part 1, ADR-0097) over `GET /help?locale=`: the
 * **published** help articles and FAQ in the page's language, as admins wrote them. The API serves
 * only published versions (`Cache-Control: private, no-cache`), so a publish, rollback or
 * unpublish shows on the next load.
 */
export const helpKey = ['help'] as const;

export function useHelpContent(locale: Locale) {
  return useQuery({
    queryKey: [...helpKey, locale],
    queryFn: ({ signal }) => api.get<HelpContentResponse>('/help', { query: { locale }, signal }),
  });
}
