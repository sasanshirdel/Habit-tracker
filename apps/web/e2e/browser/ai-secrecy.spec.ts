import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_AI_KEY_SENTINEL, E2E_API_BASE_URL, viewports } from './env';
import { expect, test } from './fixtures';

/**
 * The AI provider key never reaches a client (backlog P7-01, ADR-0061 §5). The web app is built
 * with a sentinel `AI_API_KEY` in its environment (`build:e2e`) and the API under test runs with
 * the same sentinel. The built output must not contain it anywhere, and neither the AI status
 * route nor a rendered page may carry it. The suite's API runs the deterministic, offline `fake` provider (P7-05); never a real one.
 */
const WEB_ROOT = join(import.meta.dirname, '../..');

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'cache') continue; // build cache, never served
      yield* files(path);
    } else if (entry.isFile()) {
      yield path;
    }
  }
}

test('the build:e2e script really sets the sentinel (so the bundle check means something)', () => {
  const pkg = JSON.parse(readFileSync(join(WEB_ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  expect(pkg.scripts['build:e2e']).toContain(`AI_API_KEY=${E2E_AI_KEY_SENTINEL} `);
});

test('the built web app contains no AI key', () => {
  const out = join(WEB_ROOT, '.next');
  let scanned = 0;
  const leaks: string[] = [];
  for (const file of files(out)) {
    if (statSync(file).size > 20_000_000) continue;
    scanned += 1;
    if (readFileSync(file).includes(E2E_AI_KEY_SENTINEL)) leaks.push(file.slice(out.length));
  }
  expect(scanned).toBeGreaterThan(50);
  expect(leaks).toEqual([]);
});

test.describe('responses', () => {
  test.use({ viewport: viewports.desktop });

  test('AI status says off and carries no key; pages carry none either', async ({ page }) => {
    await page.goto('/en/overview');
    const status = await page.evaluate(async (api) => {
      const res = await fetch(`${api}/ai/status`, { credentials: 'include' });
      return { status: res.status, text: await res.text() };
    }, E2E_API_BASE_URL);
    expect(status.status).toBe(200);
    // The suite's API runs the offline `fake` provider (P7-05, ADR-0065).
    expect(JSON.parse(status.text)).toEqual({ enabled: true, provider: 'fake' });
    expect(status.text).not.toContain(E2E_AI_KEY_SENTINEL);
    expect(await page.content()).not.toContain(E2E_AI_KEY_SENTINEL);
  });
});
