import { Controller, Get, Header } from '@nestjs/common';
import type { SystemStatusResponse } from '@habit/shared-types';
import { Public } from '../../common/auth/index.js';
import { AvailableDuringMaintenance } from '../../common/system/index.js';
import { ApiDoc, ApiTag } from '../../openapi/api-doc.decorator.js';
import { toStatusResponse } from './system-status.js';
import { SystemStatusService } from './system-status.service.js';
import { systemStatusResponseSchema } from './system.schemas.js';

/**
 * `GET /api/v1/system/status` (backlog P10-12 part 1, ADR-0091): which optional modules are
 * available and whether the service is in maintenance, so the web app can hide switched-off
 * modules and show its maintenance screen. Public (the sign-in page needs it too), served during
 * maintenance, rate-limited like any route. Holds no configuration value, secret or admin data.
 */
@ApiTag('System', 'Module availability and maintenance state for clients.')
@Public()
@AvailableDuringMaintenance()
@Controller('system')
export class SystemStatusController {
  constructor(private readonly system: SystemStatusService) {}

  @ApiDoc({
    operationId: 'getSystemStatus',
    summary: 'Module availability and maintenance state',
    description:
      'Every module key with whether it is available now, and the maintenance state (optional ' +
      'notice in fa / en, suggested retry). Public; answers during maintenance.',
    responses: {
      200: { description: 'The current system status.', schema: systemStatusResponseSchema },
    },
  })
  @Header('Cache-Control', 'no-store')
  @Get('status')
  async status(): Promise<SystemStatusResponse> {
    return toStatusResponse(await this.system.snapshot());
  }
}
