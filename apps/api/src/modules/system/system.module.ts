import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { SystemAvailabilityGuard } from './system-availability.guard.js';
import { SystemStatusController } from './system-status.controller.js';
import { SystemStatusService } from './system-status.service.js';

/**
 * Module switches and maintenance mode (backlog P10-12 part 1, ADR-0091): the cached system status,
 * the global {@link SystemAvailabilityGuard} and the public `GET /api/v1/system/status`. Imported
 * by `AppModule` right after the rate limiter (global guards run in registration order) and before
 * the identity module's authentication guard. `@Global()` so the admin module's system controller
 * can read and invalidate the status; the writes themselves live in the admin module (audited).
 */
@Global()
@Module({
  controllers: [SystemStatusController],
  providers: [SystemStatusService, { provide: APP_GUARD, useClass: SystemAvailabilityGuard }],
  exports: [SystemStatusService],
})
export class SystemModule {}
