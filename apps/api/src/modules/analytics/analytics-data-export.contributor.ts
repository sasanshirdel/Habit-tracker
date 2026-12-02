import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';

/**
 * The analytics section (`analytics`) of the user's data export (P6-01, ADR-0025, ADR-0055).
 * Snapshots are derived values — every one is recomputed from the habits, goals, tasks and focus
 * sections of the same file — so they are left out and the section is empty. Account deletion
 * needs nothing here: the table cascades from `users`.
 */
@Injectable()
export class AnalyticsDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'analytics';
  readonly tables = {
    analytics_snapshots: {
      excluded: 'Derived metric values, recomputable from the other sections (ADR-0055)',
    },
  } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  collect(): Promise<unknown> {
    return Promise.resolve({});
  }
}
