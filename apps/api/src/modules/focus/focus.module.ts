import { Module } from '@nestjs/common';
import { FocusController } from './focus.controller.js';
import { FocusDataExportContributor } from './focus-data-export.contributor.js';
import { FocusService } from './focus.service.js';

/**
 * Focus feature module (backlog P5-01, ADR-0049): the `focus_settings` and `focus_sessions`
 * tables, the Pomodoro timer API under `/focus` and the `focus` export section. The timer rules
 * come from the pure engine in `@habit/habit-engine`.
 */
@Module({
  controllers: [FocusController],
  providers: [FocusService, FocusDataExportContributor],
  exports: [FocusService],
})
export class FocusModule {}
