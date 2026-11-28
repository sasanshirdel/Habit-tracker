/**
 * Design tokens — the single source of truth for colours and typography.
 * Values start from PRD §2.2 ("Suggested initial tokens") and are checked for WCAG 2.2 AA
 * contrast by `contrast.test.ts` (backlog P1-09). Components reference tokens through CSS
 * variables (`tokens.css` → Tailwind theme in `styles.css`), never raw hex values.
 *
 * Keep `tokens.css` in sync with this file; `tokens.test.ts` enforces it.
 */

export const themeNames = ['dark', 'light'] as const;
export type ThemeName = (typeof themeNames)[number];

export const colorTokenNames = [
  'background',
  'surface',
  'surface-secondary',
  'surface-elevated',
  'text-primary',
  'text-secondary',
  'accent',
  'accent-foreground',
  'danger',
  'danger-foreground',
  'border',
  'border-strong',
] as const;
export type ColorTokenName = (typeof colorTokenNames)[number];

export const colors: Record<ThemeName, Record<ColorTokenName, string>> = {
  dark: {
    background: '#101010',
    surface: '#181818',
    'surface-secondary': '#222222',
    'surface-elevated': '#292929',
    'text-primary': '#F5F2EA',
    // PRD: "muted neutral tones". AA on every dark surface (≥ 5.8:1).
    'text-secondary': '#A8A39A',
    accent: '#D6B45B',
    // Text/icons on an accent fill (primary buttons).
    'accent-foreground': '#101010',
    // Errors and destructive actions (no PRD value; chosen for AA on every surface).
    danger: '#F28B82',
    'danger-foreground': '#101010',
    // Decorative separators only (cards, dividers) — below 3:1 by design.
    border: '#303030',
    // Boundaries that identify a control (inputs, outline buttons): ≥ 3:1 (WCAG 1.4.11).
    'border-strong': '#7A756C',
  },
  light: {
    background: '#FBF9F4',
    surface: '#FFFFFF',
    'surface-secondary': '#F3F0E9',
    // PRD gives no light elevated/border/secondary-text values — chosen in Phase 1, AA-checked.
    'surface-elevated': '#FFFFFF',
    'text-primary': '#28251F',
    'text-secondary': '#6B655A',
    // PRD suggests #A9802C, which reaches only ~3.4:1 on the light background (fails AA for
    // text). Darkened to the same hue for ≥ 4.5:1 on every light surface; see ADR-0013.
    accent: '#8A6420',
    'accent-foreground': '#FFFFFF',
    danger: '#B3261E',
    'danger-foreground': '#FFFFFF',
    border: '#E4DED2',
    'border-strong': '#8A8376',
  },
};

/**
 * Landing-page palette (ADR-0033). The public marketing page at `/{locale}` uses a deeper,
 * warmer canvas than the app, with its own text steps and gold. Dark values follow the
 * reference's tone; light values are chosen here and AA-checked like the app tokens
 * (`contrast.test.ts`): text, secondary, dim, gold, gold-bright and danger are ≥ 4.5:1 on every
 * landing surface; muted and gold-muted are for large or decorative marks only (≥ 3:1).
 * Hairlines are derived in CSS with `color-mix()` from `landing-text`, never raw values.
 */
export const landingColorTokenNames = [
  'landing-canvas',
  'landing-surface',
  'landing-surface-2',
  'landing-surface-3',
  'landing-text',
  'landing-text-secondary',
  'landing-text-dim',
  'landing-text-muted',
  'landing-gold',
  'landing-gold-bright',
  'landing-gold-muted',
  'landing-on-gold',
  'landing-danger',
] as const;
export type LandingColorTokenName = (typeof landingColorTokenNames)[number];

export const landingColors: Record<ThemeName, Record<LandingColorTokenName, string>> = {
  dark: {
    'landing-canvas': '#090A09',
    'landing-surface': '#111210',
    'landing-surface-2': '#151613',
    'landing-surface-3': '#191A17',
    'landing-text': '#F2EFE8',
    'landing-text-secondary': '#AAA59B',
    'landing-text-dim': '#85817A',
    'landing-text-muted': '#716D65',
    'landing-gold': '#D8AA52',
    'landing-gold-bright': '#E8BD69',
    'landing-gold-muted': '#84672F',
    'landing-on-gold': '#15110A',
    'landing-danger': '#E0877A',
  },
  light: {
    'landing-canvas': '#F7F4EC',
    'landing-surface': '#FFFDF8',
    'landing-surface-2': '#F3EFE6',
    'landing-surface-3': '#FBF8F1',
    'landing-text': '#1B1A17',
    'landing-text-secondary': '#57534B',
    'landing-text-dim': '#66615A',
    'landing-text-muted': '#7F796E',
    // Same gold as the app's light accent (ADR-0013): the reference gold fails AA on light.
    'landing-gold': '#8A6420',
    'landing-gold-bright': '#7A5718',
    'landing-gold-muted': '#A07A35',
    'landing-on-gold': '#FFFFFF',
    'landing-danger': '#B3261E',
  },
};

/** Font stacks. The variable fonts are self-hosted from @fontsource-variable (no font CDN). */
export const fontFamilies = {
  /** English / LTR. */
  latin: ['Inter Variable', 'Inter', 'system-ui', 'sans-serif'],
  /** Persian / RTL: Vazirmatn covers Arabic script and Latin, so mixed text stays consistent. */
  persian: [
    'Vazirmatn Variable',
    'Vazirmatn',
    'Inter Variable',
    'Tahoma',
    'system-ui',
    'sans-serif',
  ],
} as const;

export function cssVarName<T extends ColorTokenName | LandingColorTokenName>(
  token: T,
): `--token-${T}` {
  return `--token-${token}`;
}
