'use client';

import { useSyncExternalStore } from 'react';
import { WIDE_LAYOUT_QUERY } from '@/lib/habits/mobile';

function subscribe(onChange: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const query = window.matchMedia(WIDE_LAYOUT_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

/** Without `matchMedia` (old engines, jsdom) the matrix renders, as before P3-08. */
const getSnapshot = () =>
  typeof window.matchMedia === 'function' ? window.matchMedia(WIDE_LAYOUT_QUERY).matches : true;

/** The server cannot know the viewport: `null` until the client has measured it. */
const getServerSnapshot = () => null;

/**
 * Is the viewport wide enough for the weekly matrix (`md`, 768 px)? (backlog P3-08, ADR-0036.)
 * JavaScript rather than CSS decides, so only one of the two layouts is in the DOM (no doubled
 * accessibility tree, ids or keyboard grid). `useSyncExternalStore` keeps hydration consistent:
 * the server snapshot is `null` (the caller shows its skeleton), the client re-renders with the
 * real answer and follows rotations and window resizes.
 */
export function useWideLayout(): boolean | null {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
