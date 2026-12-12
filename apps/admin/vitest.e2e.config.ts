import { defineConfig } from 'vitest/config';

/**
 * Route tests against the production build (`next build` first): a real `next start` serves the
 * console through `proxy.ts`, and the tests read the HTTP responses — locale redirects,
 * `<html lang dir>`, the CSP nonce, noindex and the other admin security headers (P10-06).
 */
export default defineConfig({
  test: {
    include: ['e2e/**/*.e2e.test.ts'],
    environment: 'node',
    globalSetup: ['e2e/start-server.ts'],
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
