'use client';

import { useFormatter } from 'next-intl';

/** An ISO instant as a localized date and time in UTC (the console's one time zone). */
export function useDateTime(): (iso: string | null | undefined) => string {
  const format = useFormatter();
  return (iso) =>
    iso
      ? format.dateTime(new Date(iso), {
          dateStyle: 'medium',
          timeStyle: 'short',
          timeZone: 'UTC',
        })
      : '—';
}
