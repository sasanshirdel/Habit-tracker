import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { toMoodRecord } from './wellbeing.service.js';

/**
 * The wellbeing section (`wellbeing`) of the user's data export (P5-05, ADR-0025, ADR-0053): the
 * opt-in state with the consent time (`settings`, `null` if the user never chose) and every check-in
 * (`records`, also the ones kept while the feature is off). Account deletion needs nothing here:
 * both tables cascade from `users`.
 */
@Injectable()
export class WellbeingDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'wellbeing';
  readonly tables = { wellbeing_settings: 'included', mood_records: 'included' } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const [settings, records] = await Promise.all([
      db.wellbeingSettings.findUnique({ where: { userId } }),
      db.moodRecord.findMany({
        where: { userId },
        orderBy: [{ recordedAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return {
      settings: settings
        ? {
            enabled: settings.enabled,
            consentedAt: settings.consentedAt?.toISOString() ?? null,
            updatedAt: settings.updatedAt.toISOString(),
          }
        : null,
      records: records.map(toMoodRecord),
    };
  }
}
