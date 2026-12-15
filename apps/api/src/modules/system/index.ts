// Module switches and maintenance mode (backlog P10-12, ADR-0091): public entry of the module.
export { SystemJobsModule, SystemModule } from './system.module.js';
export {
  SYSTEM_STATUS_CACHE_TTL_SECONDS,
  SystemStatusService,
  maintenanceStateOf,
} from './system-status.service.js';
export {
  availabilityDecision,
  buildSnapshot,
  defaultSnapshot,
  type MaintenanceState,
  type SystemSnapshot,
} from './system-status.js';
export {
  SYSTEM_ERROR_MAX_IN_FLIGHT,
  SYSTEM_ERROR_MAX_PER_MINUTE,
  SYSTEM_ERROR_RETENTION_DAYS,
  SYSTEM_ERROR_WINDOWS_HOURS,
  SystemErrorEventsService,
  type SystemErrorGroup,
  type SystemErrorRecent,
  type SystemErrorWindowHours,
} from './system-error-events.service.js';
export {
  SECURITY_SIGNAL_FLUSH_INTERVAL_MS,
  SECURITY_SIGNAL_MAX_BUCKETS,
  SECURITY_SIGNAL_PURGE_JOB,
  SECURITY_SIGNAL_PURGE_SCHEDULE,
  SECURITY_SIGNAL_RETENTION_DAYS,
  SYSTEM_SCHEDULES,
  SecuritySignalsPurgeHandler,
  SecuritySignalsService,
  securitySignalRetentionStart,
} from './security-signals.service.js';
