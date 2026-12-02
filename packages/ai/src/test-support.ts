import type { AiClock } from './provider.js';
import type { AiCallEvent, AiLogger } from './types.js';

/**
 * Deterministic helpers for this package's tests (not exported from the package entry).
 * `sleep` records the requested delay, advances `now` and resolves at once.
 */
export class ManualClock implements AiClock {
  time = 0;
  readonly sleeps: number[] = [];

  now(): number {
    return this.time;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    this.sleeps.push(ms);
    this.time += ms;
    return Promise.resolve();
  }
}

export class MemoryLogger implements AiLogger {
  readonly events: AiCallEvent[] = [];
  call(event: AiCallEvent): void {
    this.events.push(event);
  }
}

/** A fixed sequence of "random" numbers, cycled. */
export function sequence(...values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length]!;
}
