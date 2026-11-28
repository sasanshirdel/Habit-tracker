import localFont from 'next/font/local';

/**
 * Fonts of the public landing page only (ADR-0033). Self-hosted with `next/font/local` (no font
 * CDN; CSP `font-src 'self'`), latin subset, copied unmodified from the Fontsource 5.3.0 npm
 * packages — hashes and licences in ./README.md. Persian text keeps Vazirmatn (P1-09), which the
 * app already loads; both families below fall back to it so mixed fa/en lines stay consistent.
 * The app itself keeps Inter: these classes are applied on the landing root only.
 */
export const geist = localFont({
  src: [
    { path: './geist-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: './geist-latin-500-normal.woff2', weight: '500', style: 'normal' },
    { path: './geist-latin-600-normal.woff2', weight: '600', style: 'normal' },
  ],
  variable: '--font-landing-sans',
  display: 'swap',
  fallback: ['Vazirmatn Variable', 'system-ui', 'sans-serif'],
});

export const instrumentSerif = localFont({
  src: [
    { path: './instrument-serif-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: './instrument-serif-latin-400-italic.woff2', weight: '400', style: 'italic' },
  ],
  variable: '--font-landing-serif',
  display: 'swap',
  fallback: ['Vazirmatn Variable', 'Georgia', 'serif'],
});
