'use client';

import { useEffect } from 'react';

/**
 * Scroll and pointer motion of the landing page (ADR-0033) — the layered "depth" on top of the
 * 3D hero. It renders nothing; it enhances the server-rendered page found under `#landing`:
 *
 * - `[data-reveal]` fades and rises in when it enters the viewport (staggered by `--reveal-i`);
 * - `[data-parallax]` moves with the scroll at its own depth (`data-parallax` = px per viewport);
 * - `[data-scroll-rise]` exposes its scroll progress as `--lp-p` (0 → 1) for CSS transforms;
 * - `[data-tilt]` tilts towards the pointer and moves a highlight (`--lp-mx/--lp-my`);
 * - `[data-hero]` gets a pointer-following glow (`--lp-gx/--lp-gy`);
 * - `[data-count-to]` counts up from 0 when revealed (text formatted for the page's locale).
 *
 * Without JavaScript, with `prefers-reduced-motion: reduce`, or before this runs, everything is
 * visible and still: the CSS only hides reveal targets under `[data-motion='on']`, which is set
 * here after the elements already on screen are marked visible (no flash).
 */
export function LandingMotion({ locale }: { locale: string }) {
  useEffect(() => {
    const root = document.getElementById('landing');
    if (!root) return;
    const query =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    let cleanup = start(root, locale, query?.matches ?? false);
    const onChange = () => {
      cleanup();
      cleanup = start(root, locale, query?.matches ?? false);
    };
    query?.addEventListener?.('change', onChange);
    return () => {
      query?.removeEventListener?.('change', onChange);
      cleanup();
    };
  }, [locale]);
  return null;
}

function inViewport(element: Element): boolean {
  const rect = element.getBoundingClientRect();
  return rect.top < window.innerHeight && rect.bottom > 0;
}

/** Starts the effects; returns a function that removes them and leaves the page still. */
export function start(root: HTMLElement, locale: string, reduced: boolean): () => void {
  const reveals = Array.from(root.querySelectorAll<HTMLElement>('[data-reveal]'));
  const counters = Array.from(root.querySelectorAll<HTMLElement>('[data-count-to]'));
  const number = new Intl.NumberFormat(locale);

  if (reduced || typeof IntersectionObserver !== 'function') {
    root.dataset.motion = reduced ? 'reduced' : 'off';
    for (const element of reveals) element.classList.add('is-visible');
    return () => {
      root.dataset.motion = 'off';
    };
  }

  const timers: number[] = [];
  const frames: number[] = [];

  function countUp(element: HTMLElement) {
    const target = Number(element.dataset.countTo);
    if (!Number.isFinite(target) || element.dataset.counted) return;
    element.dataset.counted = 'true';
    const startTime = performance.now();
    const duration = 1400;
    const step = (now: number) => {
      const t = Math.min(1, (now - startTime) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      element.textContent = number.format(Math.round(target * eased));
      if (t < 1) frames.push(requestAnimationFrame(step));
    };
    frames.push(requestAnimationFrame(step));
  }

  // Elements already on screen are visible before motion switches on, so nothing flashes.
  for (const element of reveals) if (inViewport(element)) element.classList.add('is-visible');
  root.dataset.motion = 'on';

  const revealObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const element = entry.target as HTMLElement;
        element.classList.add('is-visible');
        revealObserver.unobserve(element);
        for (const counter of element.querySelectorAll<HTMLElement>('[data-count-to]')) {
          countUp(counter);
        }
        if (element.matches('[data-count-to]')) countUp(element);
      }
    },
    // A low threshold: tall elements (the heat grid on a phone) never reach a high ratio.
    { threshold: 0.08, rootMargin: '0px 0px -8% 0px' },
  );
  for (const element of reveals) {
    if (element.classList.contains('is-visible')) {
      for (const counter of element.querySelectorAll<HTMLElement>('[data-count-to]')) {
        counter.dataset.counted = 'true';
      }
    } else revealObserver.observe(element);
  }
  for (const counter of counters) {
    if (!counter.closest('[data-reveal]')) countUp(counter);
  }

  // Scroll-linked depth: one rAF per scroll burst, only for elements near the viewport.
  const parallax = Array.from(root.querySelectorAll<HTMLElement>('[data-parallax]'));
  const rises = Array.from(root.querySelectorAll<HTMLElement>('[data-scroll-rise]'));
  let scrollFrame = 0;
  function onScrollFrame() {
    scrollFrame = 0;
    const vh = window.innerHeight;
    for (const element of parallax) {
      const rect = element.getBoundingClientRect();
      if (rect.bottom < -vh || rect.top > vh * 2) continue;
      // -1 when the element's centre is a viewport below the centre, +1 a viewport above.
      const offset = (vh / 2 - (rect.top + rect.height / 2)) / vh;
      const depth = Number(element.dataset.parallax) || 40;
      element.style.setProperty('--lp-shift', `${(offset * depth).toFixed(2)}px`);
    }
    for (const element of rises) {
      const rect = element.getBoundingClientRect();
      const p = Math.max(0, Math.min(1, (vh - rect.top) / (vh + rect.height * 0.5)));
      element.style.setProperty('--lp-p', p.toFixed(3));
    }
    const header = root.querySelector<HTMLElement>('[data-header]');
    if (header) header.dataset.scrolled = window.scrollY > 8 ? 'true' : 'false';
  }
  function onScroll() {
    if (!scrollFrame) scrollFrame = requestAnimationFrame(onScrollFrame);
  }
  onScrollFrame();
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });

  // Pointer-tracked tilt and light, only for fine pointers (no tilt on touch screens).
  const finePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: fine)').matches;
  const tilts = finePointer ? Array.from(root.querySelectorAll<HTMLElement>('[data-tilt]')) : [];
  const hero = root.querySelector<HTMLElement>('[data-hero]');
  const rtl = getComputedStyle(root).direction === 'rtl';
  let pointerFrame = 0;
  let lastPointer: PointerEvent | null = null;
  function onPointerFrame() {
    pointerFrame = 0;
    const event = lastPointer;
    if (!event) return;
    for (const element of tilts) {
      const rect = element.getBoundingClientRect();
      const inside =
        event.clientX >= rect.left - 40 &&
        event.clientX <= rect.right + 40 &&
        event.clientY >= rect.top - 40 &&
        event.clientY <= rect.bottom + 40;
      const x = inside ? (event.clientX - rect.left) / rect.width - 0.5 : 0;
      const y = inside ? (event.clientY - rect.top) / rect.height - 0.5 : 0;
      element.style.setProperty('--lp-ry', `${(x * 9).toFixed(2)}deg`);
      element.style.setProperty('--lp-rx', `${(-y * 7).toFixed(2)}deg`);
      element.style.setProperty('--lp-mx', `${((x + 0.5) * 100).toFixed(1)}%`);
      element.style.setProperty('--lp-my', `${((y + 0.5) * 100).toFixed(1)}%`);
      element.dataset.tilting = inside ? 'true' : 'false';
    }
    if (hero) {
      const rect = hero.getBoundingClientRect();
      if (event.clientY <= rect.bottom) {
        hero.style.setProperty('--lp-gx', `${(event.clientX - rect.left).toFixed(0)}px`);
        hero.style.setProperty('--lp-gy', `${(event.clientY - rect.top).toFixed(0)}px`);
        hero.dataset.glow = 'true';
      }
    }
  }
  function onPointer(event: PointerEvent) {
    if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
    lastPointer = event;
    if (!pointerFrame) pointerFrame = requestAnimationFrame(onPointerFrame);
  }
  window.addEventListener('pointermove', onPointer, { passive: true });
  root.dataset.dir = rtl ? 'rtl' : 'ltr';

  return () => {
    revealObserver.disconnect();
    window.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', onScroll);
    window.removeEventListener('pointermove', onPointer);
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    if (pointerFrame) cancelAnimationFrame(pointerFrame);
    for (const id of frames) cancelAnimationFrame(id);
    for (const id of timers) clearTimeout(id);
    for (const element of reveals) element.classList.add('is-visible');
    root.dataset.motion = 'off';
  };
}
