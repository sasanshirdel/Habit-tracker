# ADR-0036: Mobile habit experience — a JS breakpoint switch, a swipeable week strip, 44 px targets

- **Status:** Accepted (P3-08)
- **Date:** 2026-11-29

## Context

Backlog P3-08 (#38): a mobile-first alternative to the weekly matrix (ADR-0035) — compact week
strip, habit cards, horizontal navigation, large touch targets; a responsive switch from the
matrix; swipe/scroll direction correct in RTL; usable on 360 px screens in fa and en; Playwright
mobile-viewport tests.

Already decided: the matrix's data layer (`GET /habits/week`, `useHabitWeek`, optimistic
`useCheckIn` with per-cell rollback), status model (`cellLookOf`), value editor and create/edit
dialog (ADR-0035); the app shell's bottom bar below `md` and icon rail from `md` (P1-11); logical
CSS only (ADR-0004); signed-in pages render no user data on the server (ADR-0020). The matrix needs
about 736 px (`min-w-[46rem]`); on a phone it only scrolls sideways inside its frame.

## Decision

### 1. Layout switch: below `md` (768 px), decided in JavaScript with `useSyncExternalStore`

`HabitsView` keeps the state, the queries, the check-ins and the dialogs, and renders **either**
the matrix **or** the phone layout (`HabitsMobile`). `useWideLayout()` reads
`matchMedia('(min-width: 48rem)')` through `useSyncExternalStore`: the server snapshot is `null`
(the screen shows its skeleton), the client answers at once and follows rotations and resizes.

- Why not CSS (`hidden md:block` on both trees): both layouts would be in the DOM — two
  accessibility trees, duplicate ids and names, two keyboard grids and double rendering for 40+
  habits. Visibility toggling hides only from sight, not from cost.
- Why no hydration mismatch: the habits screen is rendered only below `AuthGate`, client-side,
  after the session check; even if it were hydrated, `getServerSnapshot` returns the same `null`
  on both sides and the real value arrives in the following render.
- Why 768 px: it is where the shell swaps the bottom bar for the rail, and the matrix's 7 columns
  plus names and stats need ~736 px. Tablets (≥ 768 px) keep the matrix (with in-frame scrolling
  on narrow tablets).
- Without `matchMedia` (jsdom, very old engines) the matrix renders, as before.

### 2. The phone layout: week strip + one card per habit for the selected day

- **Header:** previous/next week (44 px icon buttons, chevrons mirrored in RTL), the week range
  (`aria-live`), "This week" when away from it. Navigation stops at the current week (ADR-0035 #3).
- **Week strip:** seven day buttons in the account's week start and calendar (Solar Hijri +
  Persian digits for fa, Gregorian for en), `aria-pressed` for the selected day, `aria-current="date"`
  for today, a small bar of the day's progress, and an accessible name with the full date and
  "N of M done" (scheduled habits only; skipped, paused, unscheduled left out). At 360 px each day
  is ≥ 46 px wide.
- **Selected day:** today in the current week, the last day of a past week; the chosen weekday is
  kept when the week changes (Saturday → the previous Saturday).
- **Habit card:** colour bar and icon, name, the day's status in words plus the recorded value
  ("5 of 8 glasses"), one 48 px button — toggle (`aria-pressed`) for yes/no and frequency habits,
  the value sheet for count/duration/negative habits (a progress ring shows partial amounts) —
  streak, the 30-day % or the frequency period's progress for that day, a decorative 7-dot
  mini-week (`aria-hidden`; the strip is the accessible way to change day), and a 44 px menu with
  Skip / Clear for the day and Edit / Archive / Delete. Future and untracked days are inert
  (`aria-disabled`), as in the matrix. The 7-dot mini-week fits at 360 px, so cards do not scroll
  sideways.
- **Value entry:** the matrix's `ValueEditor` in a bottom-anchored `Dialog` (focus trap, Escape,
  close button, safe-area padding) with a `touch` flag for 44 px controls — no second editor.
- **Create and filter:** one row under the day header — the category filter (the same native
  select, 44 px tall) and a 44 px "New habit" button beside it. A floating action button was tried
  and dropped: at the inline end it covered the cards' own action buttons while scrolling. The
  create/edit dialog is full screen below `md` (`h-dvh`, safe-area padding). Cards end above the
  bottom bar (the shell's `main` padding includes the home indicator).

### 3. Swipe model: content follows the finger, so the direction mirrors in RTL

Pointer events on the strip (no gesture library): `pointerdown` remembers the point, `pointerup`
decides with the pure `swipeStep(dx, dy, dir)`. A swipe counts when `|dx| ≥ 48 px` and
`|dx| > 1.5·|dy|`. In LTR, dragging left (towards the inline start) shows the **next** week; in RTL
the week runs right to left, so dragging **right** shows the next week — the same "pull the later
days into view" in both directions. The strip has `touch-action: pan-y`, so vertical page scrolling
stays native, and a click that ends a swipe is swallowed so it does not also select a day. A swipe
past the current week does nothing (as the disabled Next button). The buttons remain the
accessible path; the strip's description tells screen-reader users about the swipe.

### 4. Touch targets ≥ 44 × 44 px (WCAG 2.5.5 AAA, 2.5.8 AA met with margin)

Every control of the phone layout — day buttons, card buttons, menu triggers and items, the
filter, the sheet's input and buttons, "This week", archived toggles, the dialog's close and footer
buttons — is at least 44 px. Playwright measures every visible control of the screen at 360 and
390 px. The shared `Dialog` close button grew from 40 to 44 px for every dialog.

### 5. Motion, theme, direction

Transitions are `motion-safe:` only; the sheet and full-screen dialog drop their animation under
`prefers-reduced-motion`. Colours come from tokens (light and dark). Logical properties only.

## Alternatives considered

- **CSS-only switch:** rejected (doubled DOM and accessibility tree, see 1).
- **A gesture library or scroll-snap carousel of weeks:** a dependency or three rendered weeks for a
  single horizontal gesture; scroll-snap direction in RTL also differs between engines.
- **Swipe = "previous week" in the same physical direction for both languages:** would contradict
  the strip's own order in RTL (later days on the left).
- **A separate mobile value editor:** duplicates validation and parsing; the editor gained a
  `touch` size instead.
- **Tappable mini-week dots per card:** 7 × 44 px does not fit beside the card's content at 360 px;
  the strip already selects the day for all cards.

## Open decisions (interim choices, reversible; for the owner — ROADMAP #26)

1. The switch at 768 px (`md`): tablets in portrait ≥ 768 px get the matrix.
2. Swipe direction: content follows the finger (LTR: swipe left = next week; RTL: swipe right =
   next week); 48 px threshold.
3. The selected weekday is kept across weeks; a past week otherwise opens on its last day.
4. Cards show every active habit for the selected day, including ones not scheduled that day
   (shown as "Not scheduled"), in the user's order — no hiding or re-sorting by status yet.
5. The week summary card of the matrix is not shown on phones; the strip shows per-day progress
   and the header the selected day's "N of M done".
6. "New habit" sits beside the category filter rather than in a floating button (which covered
   the cards' action buttons).

## Consequences

- One data layer and one set of check-in, editor and dialog components serve both layouts; a
  change to `HabitWeek` reaches both.
- The layout decision runs on the client, so the habits screen shows its skeleton for one render
  even on fast devices (it already waited for the session and the week read).
- `ValueEditor`, `LookIcon` and `LOOK_CLASSES` are now exported from `day-cell.tsx`; the shared
  Playwright steps live in `e2e/browser/habits-helpers.ts`.
