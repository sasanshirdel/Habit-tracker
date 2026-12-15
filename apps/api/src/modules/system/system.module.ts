import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { SECURITY_SIGNAL_RECORDER, SERVER_ERROR_RECORDER } from '../../common/index.js';
import { SecuritySignalsPurgeHandler, SecuritySignalsService } from './security-signals.service.js';
import { SystemErrorEventsService } from './system-error-events.service.js';
import { SystemAvailabilityGuard } from './system-availability.guard.js';
import { SystemStatusController } from './system-status.controller.js';
import { SystemStatusService } from './system-status.service.js';

/**
 * Module switches and maintenance mode (backlog P10-12 part 1, ADR-0091): the cached system status,
 * the global {@link SystemAvailabilityGuard} and the public `GET /api/v1/system/status`. Imported
 * by `AppModule` right after the rate limiter (global guards run in registration order) and before
 * the identity module's authentication guard. `@Global()` so the admin module's system controller
 * can read and invalidate the status; the writes themselves live in the admin module (audited).
 * Also stores unexpected server errors for the admin error view (P10-12 part 2, ADR-0093): the
 * app factory hands {@link SystemErrorEventsService} to the global exception filter through the
 * platform token `SERVER_ERROR_RECORDER`. Aggregates customer-side security signals (failed /
 * locked / suspended sign-ins, rate-limit trips) for the admin security view (P10-13 part 1,
 * ADR-0099) behind the platform token `SECURITY_SIGNAL_RECORDER`, which the rate limiter and
 * customer sign-in use.
 */
@Global()
@Module({
  controllers: [SystemStatusController],
  providers: [
    SystemStatusService,
    SystemErrorEventsService,
    { provide: SERVER_ERROR_RECORDER, useExisting: SystemErrorEventsService },
    SecuritySignalsService,
    { provide: SECURITY_SIGNAL_RECORDER, useExisting: SecuritySignalsService },
    { provide: APP_GUARD, useClass: SystemAvailabilityGuard },
  ],
  exports: [
    SystemStatusService,
    SystemErrorEventsService,
    SERVER_ERROR_RECORDER,
    SecuritySignalsService,
    SECURITY_SIGNAL_RECORDER,
  ],
})
export class SystemModule {}

/** Worker-side part: the daily security signal retention purge (registered by `WorkerModule`). */
@Module({
  providers: [SecuritySignalsService, SecuritySignalsPurgeHandler],
  exports: [SecuritySignalsPurgeHandler],
})
export class SystemJobsModule {}
