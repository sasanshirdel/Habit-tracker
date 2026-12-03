import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';

/**
 * The sync section (`sync`) of the user's data export (P8-03, ADR-0069). `idempotency_keys` is a
 * technical replay cache of responses the user already has (their own tasks, captures and
 * check-ins, all exported in their sections), kept at most 7 days: left out, so the section is
 * empty. Account deletion needs nothing here: the table cascades from `users`.
 */
@Injectable()
export class SyncDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'sync';
  readonly tables = {
    idempotency_keys: {
      excluded:
        'Replay cache of responses already exported in their own sections; expires after 7 days.',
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
