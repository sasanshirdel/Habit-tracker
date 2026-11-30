'use client';

import { focusTimerView, type FocusTimerView } from '@habit/habit-engine';
import type { FocusSession } from '@habit/shared-types';
import { useEffect, useRef, useState } from 'react';

/** The engine's timer of a stored session (instants as epoch milliseconds). */
export function timerOf(session: FocusSession) {
  return {
    kind: session.kind,
    startedAt: Date.parse(session.startedAt),
    plannedMinutes: session.plannedMinutes,
    pausedAt: session.pausedAt ? Date.parse(session.pausedAt) : null,
    pausedMs: session.pausedMs,
    interruptions: session.interruptions,
  };
}

/** The timer of `session` at this browser's clock corrected by `offsetMs`. */
export function viewAt(session: FocusSession, offsetMs: number, now = Date.now()): FocusTimerView {
  return focusTimerView(timerOf(session), now + offsetMs);
}

/**
 * The live view of the active session (ADR-0049 §4). Time always comes from the stored
 * timestamps: animation frames (while visible), a 1 s tick (throttled by the browser while
 * hidden) and `visibilitychange` only decide **when** to redraw, so a tab that slept shows the
 * right time the moment it wakes. `onEnded` fires once per fetched copy of the session when it runs out.
 */
export function useFocusClock(
  session: FocusSession | null,
  offsetMs: number,
  onEnded: (sessionId: string) => void,
): FocusTimerView | null {
  const [view, setView] = useState<FocusTimerView | null>(() =>
    session ? viewAt(session, offsetMs) : null,
  );
  const ended = useRef<FocusSession | null>(null);
  const onEndedRef = useRef(onEnded);
  useEffect(() => {
    onEndedRef.current = onEnded;
  }, [onEnded]);

  useEffect(() => {
    if (!session) return;
    let frame = 0;
    let lastSecond = -1;
    const draw = () => {
      const next = viewAt(session, offsetMs);
      const second = Math.ceil(next.remainingMs / 1000);
      if (second !== lastSecond || next.phase === 'ended') {
        lastSecond = second;
        setView(next);
      }
      // Once per fetched copy: a refetch that still finds it active (the clocks disagreed by a
      // moment) gets another chance.
      if (next.phase === 'ended' && ended.current !== session) {
        ended.current = session;
        onEndedRef.current(session.id);
      }
    };
    const loop = () => {
      draw();
      if (document.visibilityState === 'visible') frame = requestAnimationFrame(loop);
    };
    const onVisibility = () => {
      cancelAnimationFrame(frame);
      loop();
    };
    loop();
    const tick = window.setInterval(draw, 1000);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelAnimationFrame(frame);
      window.clearInterval(tick);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [session, offsetMs]);

  return session ? view : null;
}

/** `m:ss` (or `h:mm:ss`) of a duration, in the locale's digits. */
export function formatClock(ms: number, locale: string): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const two = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false });
  const one = new Intl.NumberFormat(locale, { useGrouping: false });
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${one.format(hours)}:${two.format(minutes)}:${two.format(seconds)}`
    : `${one.format(minutes)}:${two.format(seconds)}`;
}
