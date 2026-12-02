import { HttpStatus } from '@nestjs/common';
import {
  EXPERIMENT_DURATIONS,
  EXPERIMENT_LIMITS,
  EXPERIMENT_METRIC_IDS,
  EXPERIMENT_RULE_KINDS,
  EXPERIMENT_STATUSES,
  EXPERIMENT_SUBJECT_KINDS,
  type Experiment,
  type ExperimentList,
} from '@habit/shared-types';
import {
  EXPERIMENT_DURATION_VALUES,
  EXPERIMENT_METRIC_ID_VALUES,
  EXPERIMENT_RULE_KIND_VALUES,
  EXPERIMENT_STATUS_VALUES,
  EXPERIMENT_SUBJECT_KIND_VALUES,
  EXPERIMENT_VALIDATION_LIMITS,
} from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { toExperimentApiError } from './experiments-api.errors.js';
import { EXPERIMENT_SCHEDULES } from './experiments-jobs.js';
import { experimentListSchema, experimentSchema } from './experiments.schemas.js';
import {
  ExperimentInvalidPlanError,
  ExperimentNotFoundError,
  ExperimentWriteError,
} from './experiments.service.js';

describe('experiments (P6-05, ADR-0059)', () => {
  it('response schemas mirror @habit/shared-types; the shared values agree', () => {
    expectTypeOf<z.output<typeof experimentSchema>>().toExtend<Experiment>();
    expectTypeOf<Experiment>().toExtend<z.output<typeof experimentSchema>>();
    expectTypeOf<z.output<typeof experimentListSchema>>().toExtend<ExperimentList>();
    expect([...EXPERIMENT_STATUS_VALUES]).toEqual([...EXPERIMENT_STATUSES]);
    expect([...EXPERIMENT_METRIC_ID_VALUES]).toEqual([...EXPERIMENT_METRIC_IDS]);
    expect([...EXPERIMENT_SUBJECT_KIND_VALUES]).toEqual([...EXPERIMENT_SUBJECT_KINDS]);
    expect([...EXPERIMENT_DURATION_VALUES]).toEqual([...EXPERIMENT_DURATIONS]);
    expect([...EXPERIMENT_RULE_KIND_VALUES]).toEqual([...EXPERIMENT_RULE_KINDS]);
    for (const [key, value] of Object.entries(EXPERIMENT_VALIDATION_LIMITS)) {
      expect(EXPERIMENT_LIMITS[key as keyof typeof EXPERIMENT_LIMITS]).toBe(value);
    }
  });

  it('declares the hourly advance job (ADR-0026 addendum)', () => {
    expect(EXPERIMENT_SCHEDULES.map((s) => [s.id, s.job.name, s.cron])).toEqual([
      ['experiments.advance-hourly', 'experiments.advance', '20 * * * *'],
    ]);
  });

  it('maps domain errors to the API envelope', () => {
    const notFound = toExperimentApiError(new ExperimentNotFoundError()) as ApiException;
    expect(notFound).toBeInstanceOf(ApiException);
    expect(notFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    const rec = toExperimentApiError(new ExperimentNotFoundError('recommendation')) as ApiException;
    expect(rec.message).toMatch(/Recommendation/);
    const conflict = toExperimentApiError(
      new ExperimentWriteError('CONFLICT', 'no', { reason: 'window_open' }),
    ) as ApiException;
    expect(conflict.getStatus()).toBe(HttpStatus.CONFLICT);
    const invalid = toExperimentApiError(
      new ExperimentInvalidPlanError([
        { code: 'custom', path: ['successRule', 'value'], message: 'x', input: 2 },
      ]),
    ) as ApiException;
    expect(invalid.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    const other = new Error('x');
    expect(toExperimentApiError(other)).toBe(other);
  });
});
