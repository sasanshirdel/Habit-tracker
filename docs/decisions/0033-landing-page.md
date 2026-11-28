# ADR-0033: Public landing page — reference-inspired design, self-hosted fonts, WebGL hero and scroll motion

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

`/{locale}` showed the Phase 0 placeholder ("Build better habits." and two buttons). The owner asked
for a real marketing page "like apexhabit.app, with 3D and '8D' animations much better than APEX,
using APEX's typography and text colours". "8D" was clarified as rich, layered, scroll-driven
motion — parallax depth, scroll-linked transforms, pointer-tracked tilt and light, staggered
reveals — on top of real 3D.

Constraints that shaped the decision:

- **Legal boundary.** The reference may inform layout rhythm, type choices and colour tone only.
  No text, logo, imagery, brand or code is copied; every word on the page is written for this
  product, in English and Persian.
- **Truthfulness.** The product is in early access. The habit screens are not shipped yet
  (Phase 3 API work is merged, P3-05 streaks are in review, the web UI follows). The page may
  describe what the product is built around, but must not invent features, prices, testimonials
  or numbers, and must say which parts are planned.
- **Platform rules.** Nonce CSP with no inline scripts (ADR-0011); design tokens only, no raw
  colours (P1-09, `design-guard.test.ts`); logical CSS only (ADR-0004); fa/en parity; no new
  dependency without a vetting record; WCAG 2.2 AA.

## Decision

### Route and structure

- `app/[locale]/page.tsx` renders `components/landing/landing-page.tsx`. The `/` → `/{locale}`
  redirect, the dashboard at `/{locale}/overview` and ROADMAP decision #10 are unchanged. Every
  "Create an account" / "Sign in" goes to the existing `/{locale}/auth/sign-up|sign-in` routes.
- Sections: sticky header (brand, in-page nav, language link, theme menu, sign in, create account)
  → full-height hero (3D art on the inline-end side, gradient shade, pointer-following gold glow,
  eyebrow, headline, sub-line, two calls to action, "Free while in early access") → infinite
  marquee of example habits → numbered sections **01** weekly record, **02** consistency (ring +
  heat grid), **03** schedule changes keep history, **04** two languages / two calendars (Solar
  Hijri + Gregorian, RTL, and today's real date), **05** privacy (export, deletion with 30-day
  window, sessions), **06** roadmap marked "Coming soon" (goals, tasks, focus, journal, insights,
  AI coach) → **07** FAQ in native `<details>` → final call to action over a CSS 3D grid horizon
  → footer with the status link.
- Mockups (`mockups.tsx`) are real HTML/CSS, not images: they translate, mirror, scale and stay
  readable by screen readers (status text per cell, labelled ring and heat grid). Their numbers
  come from `sample-data.ts` (fixed values + a seeded PRNG, so server and client agree) and every
  mockup carries a "Sample data" badge.
- Copy lives in the `home` message namespace (en + fa, parity-tested). Headlines emphasise one
  phrase with a rich-text `<em>` tag; the i18n test now formats rich messages and checks that both
  catalogues use the same tags and only `<em>`. Product names come from the existing messages
  (en "Habit Tracker", fa "ردیاب عادت"). No prices and no payment claims (asserted in the
  component test).

### Typography and colour

- **Fonts:** Geist (400/500/600) for text and Instrument Serif (regular + italic) for the hero
  headline and the emphasised words, latin subset only, copied **unmodified** from the Fontsource
  5.3.0 npm tarballs (`npm pack`, not installed as dependencies) into `apps/web/app/fonts/` with
  their SIL OFL 1.1 texts and SHA-256 hashes (`README.md` there), loaded with `next/font/local`
  (`landing.ts`) — self-hosted, `font-src 'self'`, no CDN. The classes are applied on the landing
  root only; the app keeps Inter. Persian text uses the Vazirmatn the app already ships (P1-09);
  Persian headlines use Vazirmatn bold instead of a fake italic, with zero letter-spacing.
- **Landing palette:** 13 tokens in `packages/ui/src/tokens.ts` / `tokens.css`
  (`--token-landing-canvas`, `-surface`, `-surface-2`, `-surface-3`, `-text`, `-text-secondary`,
  `-text-dim`, `-text-muted`, `-gold`, `-gold-bright`, `-gold-muted`, `-on-gold`, `-danger`) for
  dark, light and system-light. Dark values follow the reference's tone (canvas `#090A09`, text
  `#F2EFE8`, gold `#D8AA52`); light values are ours, with the light gold equal to the app's
  AA-checked light accent `#8A6420` (ADR-0013). `contrast.test.ts` checks AA: text, secondary,
  dim, gold, gold-bright and danger ≥ 4.5:1 on every landing surface; muted and gold-muted
  (large/decorative only) ≥ 3:1; text on gold ≥ 4.5:1. Hairlines and glows are derived with
  `color-mix()` from the tokens, so `design-guard.test.ts` still finds no raw colour.
- Type scale: hero h1 Instrument Serif `clamp(54px, 7.4vw, 108px)`, line-height 0.95; section h2
  Geist 500 up to 56px, line-height 0.99, letter-spacing −0.055em; header 76px (64px on phones);
  gutter `clamp(28px, 5vw, 64px)`; easing `cubic-bezier(.2,.7,.2,1)`.

### 3D hero

- `hero-gl.ts`: **vanilla WebGL2** (one file of about 650 lines, pure maths exported for tests), no library. One instanced
  draw call of 396 thin boxes — calendar-day tiles on a leaning three-row helix (gold = completed
  days, more frequent towards the recent end). Lambert + Blinn-Phong from a light that follows the
  pointer, rim light, a slow emissive pulse on completed days and depth fog into the canvas colour.
  The helix tilts towards the pointer, rotates slowly, and the camera dollies and drifts as the
  hero scrolls away. RTL mirrors the helix and its rotation. `highp` everywhere and sane depth
  planes (near 1, far 40) — the earlier attempt's speckle came from precision/depth.
- Colours are read at runtime from `--token-landing-*` on the canvas (and re-read when
  `data-theme` or the OS scheme changes), so the scene follows the theme with no colour in code.
- `hero-scene.tsx` server-renders a **CSS 3D lattice** of calendar cells (the no-JS / no-WebGL
  view), lazy-loads the GL module in the browser and cross-fades once it has drawn.
  `data-scene` = `css` | `gl` | `still`.
- **Budget:** the loop runs only while the canvas intersects the viewport and the tab is visible;
  DPR capped at 1.75; one draw call; no allocations per frame beyond two small matrices. A **single
  still frame** replaces the loop for `prefers-reduced-motion`, for software renderers
  (`WEBGL_debug_renderer_info` reports SwiftShader/llvmpipe — headless CI runs at ~1 fps) and when
  the median of frames 6–35 exceeds 50 ms. Context loss leaves the lattice.

### Motion ("8D")

`landing-motion.tsx` (renders nothing) enhances the server-rendered page: staggered reveals
(`[data-reveal]`, IntersectionObserver, threshold 0.08 so tall elements such as the heat grid on a
phone still trigger), scroll-linked parallax per element depth (`[data-parallax]`, cards in the
privacy row at three depths), scroll-driven rise/rotate of the mockups (`--lp-p`), pointer tilt and
moving highlight on cards and mockups (fine pointers only), the hero glow, the ring sweep, the
heat-grid cascade, count-up figures, a scrolled-header state, the marquee (pure CSS, paused on
hover/focus, mirrored for RTL) and the moving horizon grid. Reveals use the `translate` property
so they never fight the tilt `transform`. Reveal targets are hidden only under
`[data-motion='on']`, which is set **after** elements already on screen are marked visible — no
flash, and without JavaScript everything is visible. Reduced motion: `data-motion='reduced'`,
everything visible, no loops, marquee becomes a static wrapped list, its duplicate is hidden.

### CSP, accessibility

- No inline `<script>` or `<style>`: styles are a stylesheet; dynamic values are CSS custom
  properties set through the CSSOM or `style` attributes (`style-src-attr 'unsafe-inline'` was
  already allowed for the UI primitives, ADR-0011). The route test still checks every script
  carries the nonce; the Playwright guard fails on any CSP violation or console error.
- Skip link first, `main` focusable target, one `h1`, labelled regions per section, decorative art
  `aria-hidden`, the marquee duplicate `aria-hidden`, focus rings in gold, AA contrast as above,
  logical properties only, 390px layouts checked in both directions.

## Alternatives considered

- **three.js / react-three-fiber** — would make the scene easier to grow, but adds ~150 kB+ and a
  dependency to vet; one instanced draw call does not need it. Revisit if the 3D grows.
- **A pre-rendered video or image sequence** — heavier, not theme-aware, not RTL-mirrorable, and
  not interactive.
- **Fonts from Google Fonts / a CDN** — violates `font-src 'self'` and leaks visitors' IPs.
- **Installing `@fontsource/geist` and `@fontsource/instrument-serif`** — two more dependencies
  for five files that never change; vendoring the unmodified files with hashes and licences is
  simpler to audit.
- **Copying the reference's palette into the app tokens** — the app keeps its own tokens; the
  landing palette is separate and prefixed so it cannot leak into app screens.

## Consequences

- The page is complete without JavaScript; motion and 3D are progressive enhancement.
- Updating the fonts is a documented manual step (`apps/web/app/fonts/README.md`).
- The FAQ answer "What can I use today?" and the roadmap must be kept in step with what ships.
- New tests: `hero-gl.test.ts` (matrices, helix layout, pointer/scroll maths, renderer detection,
  slow-frame rule), `sample-data.test.ts`, `landing.test.tsx` (both locales, CTA links, skip link,
  marquee, reduced motion, no-WebGL fallback, no price claims), `e2e/browser/landing.spec.ts`
  (en + fa, guard, skip link, reveals, reduced motion, no overflow on phones); route and locale
  tests updated for the new heading.
- Owner decisions are listed in ROADMAP decision #24.
