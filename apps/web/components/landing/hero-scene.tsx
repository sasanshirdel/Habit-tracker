'use client';

import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { latticeLevels } from './sample-data';

export type HeroSceneMode = 'css' | 'gl' | 'still';

const LEVELS = latticeLevels();

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

function subscribeReducedMotion(onChange: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(REDUCED_MOTION);
  query.addEventListener?.('change', onChange);
  return () => query.removeEventListener?.('change', onChange);
}

function reducedMotionSnapshot(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_MOTION).matches;
}

/** `null` on the server: the scene only starts in the browser. */
function serverSnapshot(): boolean | null {
  return null;
}

/**
 * The hero art (ADR-0033). The server renders a CSS 3D lattice of calendar days, which is what
 * a visitor without JavaScript or WebGL2 sees. In the browser the WebGL scene (`hero-gl.ts`) is
 * loaded lazily and, once it has drawn, replaces the lattice. `data-scene` says which one is
 * showing: `css`, `gl` (animated) or `still` (one frame — reduced motion, software renderer or a
 * device that cannot keep up). Decorative: hidden from assistive technology.
 */
export function HeroScene({ mirror }: { mirror: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<HeroSceneMode>('css');
  const reduced = useSyncExternalStore<boolean | null>(
    subscribeReducedMotion,
    reducedMotionSnapshot,
    serverSnapshot,
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || reduced === null) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void import('./hero-gl')
      .then(({ startHeroGl }) => {
        if (disposed) return;
        const handle = startHeroGl(canvas, {
          mirror,
          reducedMotion: reduced,
          onMode: (next) => {
            if (!disposed) setMode(next);
          },
        });
        if (!handle) {
          setMode('css');
          return;
        }
        stop = handle.stop;
      })
      .catch(() => {
        if (!disposed) setMode('css');
      });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [mirror, reduced]);

  return (
    <div className="lp-scene" data-scene={mode} aria-hidden="true">
      <canvas ref={canvasRef} className="lp-scene__canvas" />
      <div className="lp-lattice">
        <div className="lp-lattice__plane">
          {LEVELS.map((level, i) => (
            <span
              key={i}
              className="lp-lattice__cell"
              data-level={level}
              style={{ '--i': i, '--row': Math.floor(i / 7), '--col': i % 7 } as CSSProperties}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
