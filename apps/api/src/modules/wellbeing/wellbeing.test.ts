import { HttpStatus } from '@nestjs/common';
import {
  WELLBEING_LIMITS,
  type MoodRecord,
  type MoodRecordList,
  type WellbeingSettings,
  type WellbeingSummary,
} from '@habit/shared-types';
import { WELLBEING_VALIDATION_LIMITS } from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { isSensitiveKey } from '../../common/logging/redact.js';
import { toWellbeingApiError } from './wellbeing-api.errors.js';
import {
  moodRecordListSchema,
  moodRecordSchema,
  wellbeingSettingsSchema,
  wellbeingSummarySchema,
} from './wellbeing.schemas.js';
import {
  WellbeingDailyLimitError,
  WellbeingDisabledError,
  WellbeingNotFoundError,
} from './wellbeing.service.js';

describe('wellbeing (P5-05, ADR-0053)', () => {
  it('response schemas mirror @habit/shared-types; the limits agree', () => {
    expectTypeOf<z.output<typeof wellbeingSettingsSchema>>().toEqualTypeOf<WellbeingSettings>();
    expectTypeOf<z.output<typeof moodRecordSchema>>().toEqualTypeOf<MoodRecord>();
    expectTypeOf<z.output<typeof moodRecordListSchema>>().toEqualTypeOf<MoodRecordList>();
    expectTypeOf<z.output<typeof wellbeingSummarySchema>>().toEqualTypeOf<WellbeingSummary>();
    for (const [key, value] of Object.entries(WELLBEING_VALIDATION_LIMITS)) {
      expect(WELLBEING_LIMITS[key as keyof typeof WELLBEING_LIMITS]).toBe(value);
    }
  });

  it('maps domain errors to the API envelope without echoing content', () => {
    const notFound = toWellbeingApiError(new WellbeingNotFoundError()) as ApiException;
    expect(notFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    const off = toWellbeingApiError(new WellbeingDisabledError()) as ApiException;
    expect(off.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(off.details).toEqual({ reason: 'wellbeing_disabled' });
    const full = toWellbeingApiError(new WellbeingDailyLimitError()) as ApiException;
    expect(full.getStatus()).toBe(HttpStatus.CONFLICT);
    const other = new Error('x');
    expect(toWellbeingApiError(other)).toBe(other);
  });

  it('wellbeing fields are redacted by key in every log line', () => {
    for (const key of [
      'mood',
      'energy',
      'stress',
      'note',
      'wellbeing',
      'moodRecord',
      'moodRecords',
      'wellbeingNote',
    ]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
  });
});
