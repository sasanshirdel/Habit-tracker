// Usage: node landing_shots.mjs <outDir> <shot...>  where shot = name:locale:width:height:scrollSelectorOrY[:reduced][:theme]
import { chromium } from '@playwright/test';
const [out, ...shots] = process.argv.slice(2);
const base = process.env.BASE ?? 'http://127.0.0.1:3300';
const b = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'] });
for (const spec of shots) {
  const [name, locale, w, h, scroll = '0', reduced = '', theme = ''] = spec.split(':');
  const ctx = await b.newContext({ viewport: { width: +w, height: +h }, deviceScaleFactor: 1, reducedMotion: reduced === 'reduce' ? 'reduce' : 'no-preference' });
  if (theme) await ctx.addCookies([{ name: 'theme', value: theme, url: base }]);
  const p = await ctx.newPage();
  const errors = [];
  p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text().slice(0, 200)}`); });
  p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await p.goto(`${base}/${locale}`, { waitUntil: 'networkidle' });
  await p.waitForTimeout(1500);
  if (scroll !== '0') {
    if (/^\d+$/.test(scroll)) await p.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), +scroll);
    else await p.evaluate((sel) => { const el = document.querySelector(sel); window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - 90, behavior: 'instant' }); }, scroll);
    await p.waitForTimeout(2200);
  } else await p.waitForTimeout(2200);
  const scene = await p.evaluate(() => document.querySelector('.lp-scene')?.getAttribute('data-scene'));
  const motion = await p.evaluate(() => document.querySelector('#landing')?.getAttribute('data-motion'));
  await p.screenshot({ path: `${out}/${name}.png`, timeout: 30000 });
  console.log(name, 'scene=' + scene, 'motion=' + motion, errors.length ? JSON.stringify(errors) : 'no-errors');
  await ctx.close();
}
await b.close();
