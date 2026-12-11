import { API_ERROR_CODES } from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import { LOCALIZED_ERROR_CODES } from '@/lib/api/errors';
import { messages } from './messages';

type Tree = { [key: string]: string | Tree };

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    if (typeof value === 'string') out.set(`${prefix}${key}`, value);
    else for (const [k, v] of flatten(value, `${prefix}${key}.`)) out.set(k, v);
  }
  return out;
}

const args = (message: string) => [...message.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort();
const en = flatten(messages.en as Tree);
const fa = flatten(messages.fa as Tree);

describe('admin message catalogues (fa/en)', () => {
  it('have identical keys', () => {
    expect([...fa.keys()].sort()).toEqual([...en.keys()].sort());
  });

  it('use the same ICU arguments in both locales', () => {
    for (const [key, value] of en) expect(args(fa.get(key) ?? ''), key).toEqual(args(value));
  });

  it('have no empty message', () => {
    for (const [key, value] of [...en, ...fa]) expect(value.trim(), key).not.toBe('');
  });

  it('localize every admin API error code and every code the console names', () => {
    const adminCodes = API_ERROR_CODES.filter((code) => code.startsWith('ADMIN_'));
    for (const code of adminCodes) expect(LOCALIZED_ERROR_CODES, code).toContain(code);
    for (const code of [...LOCALIZED_ERROR_CODES, 'generic']) {
      expect(en.has(`errors.${code}`), code).toBe(true);
    }
  });
});
