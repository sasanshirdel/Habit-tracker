import { execFileSync } from 'node:child_process';

/**
 * The service worker's cache version (P8-01, ADR-0067), computed once in `next.config.ts` and
 * inlined into the client as `process.env.HABIT_SW_VERSION`: an explicit `HABIT_SW_VERSION`, else
 * the CI commit (`GITHUB_SHA`), else the checked-out commit, else `dev`. Deterministic across the
 * build's worker processes (unlike a random id), and it changes with every deployed commit, so a
 * new deploy installs a new worker even when `sw.js` itself did not change.
 */
export function serviceWorkerVersion(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  git: (cwd: string) => string = gitHead,
): string {
  const candidates = [env.HABIT_SW_VERSION, env.GITHUB_SHA?.slice(0, 12)];
  for (const value of candidates) if (value && /^[A-Za-z0-9._-]{1,64}$/.test(value)) return value;
  try {
    const head = git(cwd).trim();
    return /^[0-9a-f]{7,40}$/.test(head) ? head : 'dev';
  } catch {
    return 'dev';
  }
}

function gitHead(cwd: string): string {
  return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}
