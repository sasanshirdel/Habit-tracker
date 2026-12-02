import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { exportExperiments } from './experiments.service.js';
import { exportRecommendations } from './recommendations.service.js';

/**
 * The recommendations section (`recommendations`) of the user's data export (P6-04, ADR-0025,
 * ADR-0058): every recommendation in every state with its insight snapshot, time stamps, outcome
 * and the user's feedback (reason and note), and (P6-05, ADR-0059) every experiment with its
 * hypothesis, change, windows, rule, evaluation and conclusion. Account deletion needs nothing
 * here: both tables cascade from `users`.
 */
@Injectable()
export class RecommendationsDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'recommendations';
  readonly tables = { recommendations: 'included', experiments: 'included' } as const;

  constructor(private readonly registry: UserDataExportRegistry) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    return {
      recommendations: await exportRecommendations(db, userId),
      experiments: await exportExperiments(db, userId),
    };
  }
}
