import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.js';
import { PrismaService } from '../../database/index.js';
import { RedisConnection } from '../../queue/index.js';
import {
  MAINTENANCE_OFF,
  buildSnapshot,
  decodeSnapshot,
  defaultSnapshot,
  encodeSnapshot,
  type MaintenanceState,
  type SystemSnapshot,
} from './system-status.js';

/** How long a cached system status lives in Redis (ROADMAP decision #81). */
export const SYSTEM_STATUS_CACHE_TTL_SECONDS = 15;

/** Upper bound for one cache round-trip; a slow Redis must not add latency to every request. */
export const SYSTEM_STATUS_CACHE_TIMEOUT_MS = 250;

type Timed<T> = { ok: true; value: T } | { ok: false };

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<Timed<T>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Timed<T>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false }), ms);
  });
  try {
    return await Promise.race([promise.then((value) => ({ ok: true as const, value })), timeout]);
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The server-authoritative module switches and maintenance state (backlog P10-12 part 1,
 * ADR-0091), read on every customer request by the availability guard.
 *
 * - **Source of truth**: PostgreSQL (`feature_flags`, `system_maintenance`). Writes happen only in
 *   the admin API (`AdminSystemService`), which calls {@link invalidate} after its transaction
 *   commits.
 * - **Cache**: one Redis key (`<SYSTEM_CACHE_PREFIX>:status:v1`) shared by every instance, TTL
 *   {@link SYSTEM_STATUS_CACHE_TTL_SECONDS} s. A change deletes the key, so every instance sees it
 *   on its next request; the TTL bounds staleness if a delete is ever lost.
 * - **Failure**: Redis down or slow → read the database. Database down too → the last snapshot
 *   this process read, else the registry defaults (every module on, no maintenance). Fails open on
 *   purpose: a broken settings read must not take the product down, and a request that needs the
 *   database fails on its own anyway.
 */
@Injectable()
export class SystemStatusService {
  private readonly logger = new Logger('SystemStatus');
  private readonly key: string;
  private lastKnown: SystemSnapshot | null = null;
  private readFailing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisConnection,
    config: ConfigService<Env, true>,
  ) {
    this.key = `${config.get('SYSTEM_CACHE_PREFIX', { infer: true })}:status:v1`;
  }

  async snapshot(): Promise<SystemSnapshot> {
    if (this.redis.isReady) {
      const cached = await withTimeout(
        this.redis.client.get(this.key),
        SYSTEM_STATUS_CACHE_TIMEOUT_MS,
      );
      const decoded = cached.ok ? decodeSnapshot(cached.value) : null;
      if (decoded) {
        this.lastKnown = decoded;
        return decoded;
      }
    }
    let fresh: SystemSnapshot;
    try {
      fresh = await this.read();
    } catch (error) {
      // Logged once per outage (the database's own outage is reported elsewhere).
      if (!this.readFailing) {
        this.readFailing = true;
        this.logger.warn({
          msg: 'system status read failed; serving the last known state until it recovers',
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      }
      return this.lastKnown ?? defaultSnapshot();
    }
    if (this.readFailing) {
      this.readFailing = false;
      this.logger.log({ msg: 'system status read recovered' });
    }
    this.lastKnown = fresh;
    if (this.redis.isReady) {
      await withTimeout(
        this.redis.client.set(
          this.key,
          encodeSnapshot(fresh),
          'EX',
          SYSTEM_STATUS_CACHE_TTL_SECONDS,
        ),
        SYSTEM_STATUS_CACHE_TIMEOUT_MS,
      );
    }
    return fresh;
  }

  /** Reads the stored state, bypassing the cache (the admin API's reads use this). */
  async read(): Promise<SystemSnapshot> {
    const [flags, maintenance] = await Promise.all([
      this.prisma.featureFlag.findMany({ select: { key: true, enabled: true } }),
      this.prisma.systemMaintenance.findUnique({ where: { id: 1 } }),
    ]);
    return buildSnapshot(flags, maintenance ? maintenanceStateOf(maintenance) : MAINTENANCE_OFF);
  }

  /**
   * Drops the cached status after a change committed. A failed delete is logged; the TTL then
   * bounds how long other instances serve the old state.
   */
  async invalidate(): Promise<void> {
    this.lastKnown = null;
    if (!this.redis.isReady) {
      this.logger.warn({ msg: 'system status cache not invalidated: Redis not connected' });
      return;
    }
    const done = await withTimeout(this.redis.client.del(this.key), SYSTEM_STATUS_CACHE_TIMEOUT_MS);
    if (!done.ok) this.logger.warn({ msg: 'system status cache invalidation failed' });
  }
}

export function maintenanceStateOf(row: {
  readonly enabled: boolean;
  readonly messageEn: string | null;
  readonly messageFa: string | null;
  readonly retryAfterSeconds: number | null;
  readonly startedAt: Date | null;
}): MaintenanceState {
  return {
    enabled: row.enabled,
    messageEn: row.messageEn,
    messageFa: row.messageFa,
    retryAfterSeconds: row.retryAfterSeconds,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
  };
}
