import { Module } from '@nestjs/common';
import { WellbeingController } from './wellbeing.controller.js';
import { WellbeingDataExportContributor } from './wellbeing-data-export.contributor.js';
import { WellbeingService } from './wellbeing.service.js';

/**
 * Wellbeing feature module (backlog P5-05, ADR-0053): `wellbeing_settings` and `mood_records`, the
 * API under `/wellbeing`, and the `wellbeing` export section. Off by default and private: no other
 * module reads these tables (no analytics, insights, AI or admin access).
 */
@Module({
  controllers: [WellbeingController],
  providers: [WellbeingService, WellbeingDataExportContributor],
})
export class WellbeingModule {}
