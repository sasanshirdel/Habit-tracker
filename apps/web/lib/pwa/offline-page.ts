/**
 * The offline fallback page (backlog P8-01, ADR-0067): plain, self-contained HTML — one inline
 * `<style>` with the request's CSP nonce, no scripts, no fonts, no images — so the service worker
 * can serve it from its cache with nothing else available. Colours come from the design tokens
 * (light, and dark through `prefers-color-scheme`). Pure, so it is unit-tested.
 */
import { colors } from '@habit/ui';
import { getDirection, type Locale } from '@/lib/i18n/config';

export interface OfflineCopy {
  title: string;
  heading: string;
  body: string;
  retry: string;
}

export function offlinePath(locale: Locale): string {
  return `/${locale}/offline`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function palette(theme: 'light' | 'dark'): string {
  const c = colors[theme];
  return [
    `--bg:${c.background}`,
    `--surface:${c.surface}`,
    `--text:${c['text-primary']}`,
    `--muted:${c['text-secondary']}`,
    `--accent:${c.accent}`,
    `--on-accent:${c['accent-foreground']}`,
    `--border:${c.border}`,
  ].join(';');
}

export function renderOfflinePage(locale: Locale, copy: OfflineCopy, nonce: string): string {
  const css = [
    `:root{${palette('light')};color-scheme:light dark}`,
    `@media (prefers-color-scheme:dark){:root{${palette('dark')}}}`,
    '*{box-sizing:border-box}',
    'body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:1.5rem;background:var(--bg);color:var(--text);font:1rem/1.6 system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif}',
    'main{max-width:28rem;padding:2rem;border:1px solid var(--border);border-radius:1rem;background:var(--surface);text-align:center}',
    'h1{margin:0 0 .75rem;font-size:1.5rem}',
    'p{margin:0 0 1.5rem;color:var(--muted)}',
    'a{display:inline-flex;align-items:center;justify-content:center;min-height:2.75rem;min-inline-size:2.75rem;padding-inline:1.25rem;border-radius:.5rem;background:var(--accent);color:var(--on-accent);font-weight:600;text-decoration:none}',
    'a:focus-visible{outline:3px solid var(--accent);outline-offset:3px}',
  ].join('');
  const attr = escapeHtml(nonce);
  // `href=""` reloads the URL the browser asked for (the service worker answered it with this
  // page), not `/offline` itself.
  return `<!doctype html>
<html lang="${locale}" dir="${getDirection(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(copy.title)}</title>
<style nonce="${attr}">${css}</style>
</head>
<body>
<main data-offline-page="${locale}">
<h1>${escapeHtml(copy.heading)}</h1>
<p>${escapeHtml(copy.body)}</p>
<a href="">${escapeHtml(copy.retry)}</a>
</main>
</body>
</html>
`;
}
