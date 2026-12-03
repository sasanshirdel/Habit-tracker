import { INSIGHT_TYPES } from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import { locales } from '@/lib/i18n/config';
import { messages } from '@/lib/i18n/messages';

// Backlog P6-03 (ADR-0057): insight wording is neutral and descriptive — no praise or blame, no
// personality labels and no causal claims. Every message template under `insights` in en and fa
// is scanned against these lists (whole words; Persian split on spaces and punctuation, the
// zero-width non-joiner kept inside words). P6-06 (ADR-0060): generated review templates too.

const BANNED: Record<'en' | 'fa', { words: string[]; prefixes: string[]; phrases: string[] }> = {
  en: {
    words: [
      'because',
      'cause',
      'causes',
      'caused',
      'causing',
      'therefore',
      'hence',
      'consequently',
      'good',
      'bad',
      'great',
      'excellent',
      'poor',
      'weak',
      'strong',
      'lazy',
      'fail',
      'failed',
      'failing',
      'failure',
      'should',
      'must',
      'ought',
      'proud',
      'amazing',
      'awesome',
      'terrible',
      'unfortunately',
      'sadly',
      'congratulations',
      'discipline',
      'disciplined',
      'undisciplined',
      'excuse',
      'excuses',
    ],
    prefixes: ['procrastinat', 'guilt', 'shame', 'blame'],
    phrases: [
      'due to',
      'leads to',
      'led to',
      'results in',
      'resulted in',
      'as a result',
      'thanks to',
      'well done',
      'good job',
    ],
  },
  fa: {
    words: [
      'چون',
      'چونکه',
      'زیرا',
      'باعث',
      'بنابراین',
      'خوب',
      'بد',
      'عالی',
      'ضعیف',
      'قوی',
      'تنبل',
      'تنبلی',
      'شکست',
      'باید',
      'آفرین',
      'تبریک',
      'متأسفانه',
      'افتخار',
      'سرزنش',
      'مقصر',
    ],
    prefixes: ['اهمال'],
    phrases: ['به دلیل', 'به خاطر', 'در نتیجه', 'منجر به', 'به علت'],
  },
};

function strings(node: unknown, path: string, out: [string, string][] = []): [string, string][] {
  if (typeof node === 'string') out.push([path, node]);
  else if (node && typeof node === 'object')
    for (const [k, v] of Object.entries(node)) strings(v, `${path}.${k}`, out);
  return out;
}

/** Template text without ICU syntax: arguments and plural / select keywords removed. */
function prose(template: string): string {
  return template
    .replace(/\{\s*[A-Za-z]+\s*,\s*(?:number|date|time)[^{}]*\}/g, ' ')
    .replace(/\{\s*[A-Za-z]+\s*\}/g, ' ')
    .replace(/\b(?:plural|select|one|other|few|many|zero|two)\b/g, ' ')
    .replace(/[{}#]/g, ' ');
}

const tokens = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{M}\u200c'’]+/u)
    .map((w) => w.replace(/^['’]+|['’]+$/g, ''))
    .filter(Boolean);

describe('insight wording (no judgments, no causal claims)', () => {
  it.each(locales)('%s: every insights template avoids the banned words', (locale) => {
    const list = BANNED[locale];
    const all = strings(messages[locale].insights, 'insights');
    expect(all.length).toBeGreaterThan(40);
    for (const [path, template] of all) {
      const text = prose(template);
      const words = tokens(text);
      for (const w of words) {
        expect(list.words.includes(w), `${path}: "${w}"`).toBe(false);
        for (const p of list.prefixes) expect(w.startsWith(p), `${path}: "${w}"`).toBe(false);
      }
      const joined = ` ${words.join(' ')} `;
      for (const phrase of list.phrases) {
        expect(joined.includes(` ${phrase} `), `${path}: "${phrase}"`).toBe(false);
      }
    }
  });

  // P7-05 (ADR-0065): the coach screen's own copy (not the model's answers) is neutral too.
  it.each(locales)('%s: every AI coach screen message avoids the banned words', (locale) => {
    const list = BANNED[locale];
    const all = strings(messages[locale].coach, 'coach');
    expect(all.length).toBeGreaterThan(40);
    for (const [path, template] of all) {
      const words = tokens(prose(template));
      for (const w of words) {
        expect(list.words.includes(w), `${path}: "${w}"`).toBe(false);
        for (const p of list.prefixes) expect(w.startsWith(p), `${path}: "${w}"`).toBe(false);
      }
      const joined = ` ${words.join(' ')} `;
      for (const phrase of list.phrases) {
        expect(joined.includes(` ${phrase} `), `${path}: "${phrase}"`).toBe(false);
      }
    }
  });

  // P7-06 (ADR-0066): the AI planning sheets' own copy is neutral too.
  it.each(locales)('%s: every AI planning message avoids the banned words', (locale) => {
    const list = BANNED[locale];
    const all = strings(messages[locale].aiPlanning, 'aiPlanning');
    expect(all.length).toBeGreaterThan(25);
    for (const [path, template] of all) {
      const words = tokens(prose(template));
      for (const w of words) {
        expect(list.words.includes(w), `${path}: "${w}"`).toBe(false);
        for (const p of list.prefixes) expect(w.startsWith(p), `${path}: "${w}"`).toBe(false);
      }
      const joined = ` ${words.join(' ')} `;
      for (const phrase of list.phrases) {
        expect(joined.includes(` ${phrase} `), `${path}: "${phrase}"`).toBe(false);
      }
    }
  });

  // P6-06 (ADR-0060): generated reviews use the same neutral, descriptive wording.
  it.each(locales)('%s: every generated review template avoids the banned words', (locale) => {
    const list = BANNED[locale];
    const all = strings(messages[locale].reviews.generated, 'reviews.generated');
    expect(all.length).toBeGreaterThan(60);
    for (const [path, template] of all) {
      const words = tokens(prose(template));
      for (const w of words) {
        expect(list.words.includes(w), `${path}: "${w}"`).toBe(false);
        for (const p of list.prefixes) expect(w.startsWith(p), `${path}: "${w}"`).toBe(false);
      }
      const joined = ` ${words.join(' ')} `;
      for (const phrase of list.phrases) {
        expect(joined.includes(` ${phrase} `), `${path}: "${phrase}"`).toBe(false);
      }
    }
  });

  it('the scanner catches banned words (self-check)', () => {
    const hit = (locale: 'en' | 'fa', s: string) => {
      const words = tokens(prose(s));
      const joined = ` ${words.join(' ')} `;
      const list = BANNED[locale];
      return (
        words.some((w) => list.words.includes(w) || list.prefixes.some((p) => w.startsWith(p))) ||
        list.phrases.some((p) => joined.includes(` ${p} `))
      );
    };
    expect(hit('en', 'Completion dropped because of {count} misses.')).toBe(true);
    expect(hit('en', 'A Strong habit!')).toBe(true);
    expect(hit('en', 'Lower due to travel')).toBe(true);
    expect(hit('en', 'You procrastinated')).toBe(true);
    expect(hit('en', 'Completed {completedCount} of {judgedCount} days.')).toBe(false);
    expect(hit('fa', 'این عادت ضعیف است')).toBe(true);
    expect(hit('fa', 'به دلیل سفر')).toBe(true);
    expect(hit('fa', '{completedCount} مورد از {judgedCount} انجام شد.')).toBe(false);
  });

  it.each(locales)(
    '%s: every detector type has title, description, action and success',
    (locale) => {
      const types = messages[locale].insights.types as Record<string, Record<string, string>>;
      expect(Object.keys(types).sort()).toEqual([...INSIGHT_TYPES].sort());
      for (const t of INSIGHT_TYPES)
        expect(Object.keys(types[t]!).sort()).toEqual([
          'action',
          'description',
          'success',
          'title',
        ]);
    },
  );
});
