import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.js';
import { PrismaService } from '../../database/index.js';
import { RedisConnection } from '../../queue/index.js';
import {
  decodeSnapshot,
  encodeSnapshot,
  isContentKind,
  sortPublished,
  type PublishedContentItem,
} from './content-snapshot.js';

/** How long the published help content lives in Redis; a publish deletes it at once. */
export const HELP_CONTENT_CACHE_TTL_SECONDS = 300;

/** Upper bound for one cache round-trip; a slow Redis falls back to the database. */
const CACHE_TIMEOUT_MS = 250;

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
 * The published help content (backlog P10-10 part 1, ADR-0097), read by `GET /api/v1/help`.
 *
 * - **Source of truth**: PostgreSQL (`content_entries`, `content_versions`); only versions in
 *   status `published` are ever read here — drafts and archived versions never reach customers.
 *   Writes happen only in the admin API (`AdminContentService`, audited), which calls
 *   {@link invalidate} after its transaction commits.
 * - **Cache**: one Redis key (`<SYSTEM_CACHE_PREFIX>:help-content:v1`) shared by every instance,
 *   TTL {@link HELP_CONTENT_CACHE_TTL_SECONDS} s. A publish / rollback / unpublish deletes it, so
 *   every instance serves the change on its next request; the TTL bounds staleness if a delete is
 *   ever lost.
 * - **Failure**: Redis down or slow → read the database (no stale fallback: a request that cannot
 *   read the database fails like any other).
 */
@Injectable()
export class ContentService {
  private readonly logger = new Logger('HelpContent');
  private readonly key: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisConnection,
    config: ConfigService<Env, true>,
  ) {
    this.key = `${config.get('SYSTEM_CACHE_PREFIX', { infer: true })}:help-content:v1`;
  }

  async published(): Promise<PublishedContentItem[]> {
    if (this.redis.isReady) {
      const cached = await withTimeout(this.redis.client.get(this.key), CACHE_TIMEOUT_MS);
      const decoded = cached.ok ? decodeSnapshot(cached.value) : null;
      if (decoded) return decoded;
    }
    const fresh = await this.readPublished();
    if (this.redis.isReady) {
      await withTimeout(
        this.redis.client.set(
          this.key,
          encodeSnapshot(fresh),
          'EX',
          HELP_CONTENT_CACHE_TTL_SECONDS,
        ),
        CACHE_TIMEOUT_MS,
      );
    }
    return fresh;
  }

  /** The published versions, bypassing the cache. */
  async readPublished(): Promise<PublishedContentItem[]> {
    const rows = await this.prisma.contentVersion.findMany({
      where: { status: 'published' },
      select: {
        version: true,
        sortOrder: true,
        titleEn: true,
        titleFa: true,
        bodyEn: true,
        bodyFa: true,
        publishedAt: true,
        entry: { select: { kind: true, slug: true } },
      },
    });
    const items: PublishedContentItem[] = [];
    for (const row of rows) {
      if (!isContentKind(row.entry.kind)) continue; // CHECK makes this unreachable
      items.push({
        kind: row.entry.kind,
        slug: row.entry.slug,
        version: row.version,
        sortOrder: row.sortOrder,
        titleEn: row.titleEn,
        titleFa: row.titleFa,
        bodyEn: row.bodyEn,
        bodyFa: row.bodyFa,
        publishedAt: (row.publishedAt ?? new Date(0)).toISOString(),
      });
    }
    return sortPublished(items);
  }

  /**
   * Drops the cached content after a published change committed. A failed delete is logged; the
   * TTL then bounds how long other instances serve the old content.
   */
  async invalidate(): Promise<void> {
    if (!this.redis.isReady) {
      this.logger.warn({ msg: 'help content cache not invalidated: Redis not connected' });
      return;
    }
    const done = await withTimeout(this.redis.client.del(this.key), CACHE_TIMEOUT_MS);
    if (!done.ok) this.logger.warn({ msg: 'help content cache invalidation failed' });
  }
}
