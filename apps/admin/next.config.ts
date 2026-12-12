import { existsSync } from 'node:fs';
import path from 'node:path';
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';
import { ADMIN_SECURITY_HEADERS } from './lib/security/headers';

// The repository-root `.env` (from `.env.example`), so `NEXT_PUBLIC_ADMIN_API_BASE_URL` reaches the
// build; real env and `apps/admin/.env*` still win. Runs before `NEXT_PUBLIC_*` values are inlined.
const rootEnv = path.resolve(import.meta.dirname, '..', '..', '.env');
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);
if (!process.env.NEXT_PUBLIC_ADMIN_API_BASE_URL) {
  console.warn(
    '[admin] NEXT_PUBLIC_ADMIN_API_BASE_URL is not set: the console calls /api/v1 on its own ' +
      'origin, which answers 404 unless a reverse proxy routes /api to the API. For local ' +
      'development set NEXT_PUBLIC_ADMIN_API_BASE_URL=http://localhost:4000/api/v1 in the root .env.',
  );
}

const withNextIntl = createNextIntlPlugin('./lib/i18n/request.ts');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  transpilePackages: ['@habit/ui'],
  async headers() {
    // Static security headers on every path (ADR-0089). The per-request CSP is set in proxy.ts.
    return [{ source: '/:path*', headers: [...ADMIN_SECURITY_HEADERS] }];
  },
};

export default withNextIntl(nextConfig);
