import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * As in apps/web (AGENTS.md, ADR-0004, ADR-0013): no raw colour values and no physical left/right
 * styling in the admin console — colours come from `@habit/ui` tokens, layout uses logical CSS so
 * it mirrors in Persian (RTL). The class-name rule is also enforced by the shared ESLint config.
 */
const appRoot = join(import.meta.dirname, '..');
const RAW_COLOUR =
  /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b(?![-\w])|\b(?:rgba?|hsla?|oklch|oklab)\(\s*\d/i;
const PHYSICAL_CSS =
  /(^|[\s;{])(margin|padding|border|inset)-(left|right)\b|(^|[\s;{])(left|right)\s*:|(text-align|float|clear)\s*:\s*(left|right)\b/m;
const COMMENT = /^\s*(\/\/|\/\*|\*)/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', '.next', 'e2e'].includes(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (/\.test\.tsx?$/.test(entry.name)) return [];
    return /\.(tsx?|css)$/.test(entry.name) ? [path] : [];
  });
}

const files = sourceFiles(appRoot);

describe('admin design guards', () => {
  it('scans the app', () => {
    expect(files.some((f) => f.endsWith('globals.css'))).toBe(true);
    expect(files.some((f) => f.endsWith('console-shell.tsx'))).toBe(true);
  });

  it.each(files.map((f) => [relative(appRoot, f), f]))('%s', (_name, file) => {
    const lines = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => !COMMENT.test(line));
    expect(lines.filter((line) => RAW_COLOUR.test(line))).toEqual([]);
    if (file.endsWith('.css')) expect(lines.filter((line) => PHYSICAL_CSS.test(line))).toEqual([]);
  });
});
