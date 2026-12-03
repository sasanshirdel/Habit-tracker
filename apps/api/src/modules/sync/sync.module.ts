import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { IdempotencyInterceptor } from './idempotency.interceptor.js';
import { IdempotencyPurgeHandler, IdempotencyPurgeService } from './idempotency-purge.js';
import { IdempotencyStore } from './idempotency.store.js';
import { SyncDataExportContributor } from './sync-data-export.contributor.js';

/**
 * Sync feature module (backlog P8-03, ADR-0069): server-side idempotency of the writes the
 * offline queue replays — the `idempotency_keys` table and the global interceptor that honours
 * `X-Operation-Id` / `Idempotency-Key` on routes marked `@Idempotent()`.
 */
@Module({
  providers: [
    IdempotencyStore,
    SyncDataExportContributor,
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
  ],
})
export class SyncModule {}

/** Worker-side part: the hourly purge of expired records (registered by `WorkerModule`). */
@Module({
  providers: [IdempotencyPurgeService, IdempotencyPurgeHandler],
  exports: [IdempotencyPurgeHandler],
})
export class SyncJobsModule {}
