import type { MetadataRoute } from 'next';

/** The admin console is never crawled (ADR-0089); `X-Robots-Tag` covers every response too. */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: '*', disallow: '/' } };
}
