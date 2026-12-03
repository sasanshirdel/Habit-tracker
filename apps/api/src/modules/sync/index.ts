/**
 * Public surface of the sync feature module (ADR-0006: other code imports only this file).
 *
 * P8-03 (ADR-0069): server-side idempotency of replayed offline writes (the `idempotency_keys`
 * table, the global interceptor for routes marked `@Idempotent()`), its hourly purge and the
 * (empty) `sync` export section.
 */
export {
  IDEMPOTENCY_PURGE_JOB,
  IDEMPOTENCY_PURGE_SCHEDULE,
  IdempotencyPurgeHandler,
  IdempotencyPurgeService,
  SYNC_SCHEDULES,
} from './idempotency-purge.js';
export { IdempotencyInterceptor, handleIdempotent } from './idempotency.interceptor.js';
export { IdempotencyStore } from './idempotency.store.js';
export {
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
  canonicalJson,
  decide,
  readOperationId,
  requestHash,
} from './idempotency.js';
export { SyncDataExportContributor } from './sync-data-export.contributor.js';
export { SyncJobsModule, SyncModule } from './sync.module.js';
