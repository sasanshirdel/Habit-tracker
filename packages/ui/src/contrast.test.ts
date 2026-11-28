import { describe, expect, it } from 'vitest';
import { WCAG_AA, contrastRatio, relativeLuminance } from './contrast.js';
import {
  colors,
  habitColorTokenNames,
  habitColors,
  landingColors,
  themeNames,
  type ColorTokenName,
  type LandingColorTokenName,
} from './tokens.js';

const surfaces: ColorTokenName[] = [
  'background',
  'surface',
  'surface-secondary',
  'surface-elevated',
];

describe('contrastRatio', () => {
  it('matches the WCAG reference values', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrastRatio('#FFFFFF', '#FFFFFF')).toBe(1);
    expect(contrastRatio('#777777', '#FFFFFF')).toBeCloseTo(4.48, 2);
    expect(relativeLuminance('#ffffff')).toBe(1);
    expect(() => relativeLuminance('red')).toThrow();
  });
});

describe.each(themeNames)('WCAG 2.2 AA contrast — %s theme (P1-09)', (theme) => {
  const t = colors[theme];
  const ratio = (fg: ColorTokenName, bg: ColorTokenName) => contrastRatio(t[fg], t[bg]);

  it.each(['text-primary', 'text-secondary', 'accent', 'danger'] as const)(
    '%s is readable text (≥ 4.5:1) on every surface',
    (fg) => {
      for (const bg of surfaces) {
        expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(WCAG_AA.text);
      }
    },
  );

  it('text on accent and danger fills is ≥ 4.5:1', () => {
    expect(ratio('accent-foreground', 'accent')).toBeGreaterThanOrEqual(WCAG_AA.text);
    expect(ratio('danger-foreground', 'danger')).toBeGreaterThanOrEqual(WCAG_AA.text);
  });

  it('control boundaries (border-strong) and the focus ring (accent) are ≥ 3:1 on every surface', () => {
    for (const bg of surfaces) {
      expect(ratio('border-strong', bg), `border-strong on ${bg}`).toBeGreaterThanOrEqual(
        WCAG_AA.nonText,
      );
      expect(ratio('accent', bg), `accent on ${bg}`).toBeGreaterThanOrEqual(WCAG_AA.nonText);
    }
  });
});

it('documents why the PRD light accent was darkened', () => {
  // PRD §2.2 suggests #A9802C for light: below AA for text on the light background.
  expect(contrastRatio('#A9802C', colors.light.background)).toBeLessThan(WCAG_AA.text);
});

const landingSurfaces: LandingColorTokenName[] = [
  'landing-canvas',
  'landing-surface',
  'landing-surface-2',
  'landing-surface-3',
];

describe.each(themeNames)(
  'WCAG 2.2 AA contrast — landing palette, %s theme (ADR-0033)',
  (theme) => {
    const t = landingColors[theme];
    const ratio = (fg: LandingColorTokenName, bg: LandingColorTokenName) =>
      contrastRatio(t[fg], t[bg]);

    it.each([
      'landing-text',
      'landing-text-secondary',
      'landing-text-dim',
      'landing-gold',
      'landing-gold-bright',
      'landing-danger',
    ] as const)('%s is readable text (≥ 4.5:1) on every landing surface', (fg) => {
      for (const bg of landingSurfaces) {
        expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(WCAG_AA.text);
      }
    });

    it.each(['landing-text-muted', 'landing-gold-muted'] as const)(
      '%s (large or decorative marks only) is ≥ 3:1 on every landing surface',
      (fg) => {
        for (const bg of landingSurfaces) {
          expect(ratio(fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(WCAG_AA.nonText);
        }
      },
    );

    it('text on the gold fills (primary call to action, hover) is ≥ 4.5:1', () => {
      expect(ratio('landing-on-gold', 'landing-gold')).toBeGreaterThanOrEqual(WCAG_AA.text);
      expect(ratio('landing-on-gold', 'landing-gold-bright')).toBeGreaterThanOrEqual(WCAG_AA.text);
    });
  },
);

it('keeps the light landing gold equal to the light app accent (one AA-checked gold)', () => {
  expect(landingColors.light['landing-gold']).toBe(colors.light.accent);
});

describe.each(themeNames)('habit palette marks, %s theme (P3-07, ADR-0035)', (theme) => {
  it.each(habitColorTokenNames)('%s is ≥ 3:1 on every app surface', (token) => {
    for (const surface of [
      'background',
      'surface',
      'surface-secondary',
      'surface-elevated',
    ] as const) {
      expect(
        contrastRatio(habitColors[theme][token], colors[theme][surface]),
        `${token} on ${surface}`,
      ).toBeGreaterThanOrEqual(WCAG_AA.nonText);
    }
  });
});
