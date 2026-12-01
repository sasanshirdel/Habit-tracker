import { describe, expect, it } from 'vitest';
import {
  moodRecordCreateSchema,
  moodRecordUpdateSchema,
  wellbeingRangeQuerySchema,
  wellbeingSettingsSaveSchema,
} from './wellbeing.js';

// Input rules of wellbeing check-ins (P5-05, ADR-0053).
describe('wellbeing input rules', () => {
  it('opting in needs explicit consent; deleting data is only for opting out', () => {
    expect(wellbeingSettingsSaveSchema.safeParse({ enabled: true }).success).toBe(false);
    expect(wellbeingSettingsSaveSchema.safeParse({ enabled: true, consent: false }).success).toBe(
      false,
    );
    expect(wellbeingSettingsSaveSchema.parse({ enabled: true, consent: true })).toEqual({
      enabled: true,
      consent: true,
    });
    expect(wellbeingSettingsSaveSchema.parse({ enabled: false, deleteData: true })).toEqual({
      enabled: false,
      deleteData: true,
    });
    expect(
      wellbeingSettingsSaveSchema.safeParse({ enabled: true, consent: true, deleteData: true })
        .success,
    ).toBe(false);
    expect(wellbeingSettingsSaveSchema.safeParse({ enabled: false, x: 1 }).success).toBe(false);
  });

  it('a record needs at least one metric 1..5 and a short note', () => {
    expect(moodRecordCreateSchema.parse({ mood: 3 })).toEqual({
      mood: 3,
      energy: null,
      stress: null,
      note: null,
    });
    expect(moodRecordCreateSchema.safeParse({}).success).toBe(false);
    expect(moodRecordCreateSchema.safeParse({ mood: null, note: 'x' }).success).toBe(false);
    expect(moodRecordCreateSchema.safeParse({ stress: 0 }).success).toBe(false);
    expect(moodRecordCreateSchema.safeParse({ stress: 6 }).success).toBe(false);
    expect(moodRecordCreateSchema.safeParse({ energy: 2.5 }).success).toBe(false);
    expect(moodRecordCreateSchema.parse({ energy: 5, note: '  خوب  ' }).note).toBe('خوب');
    expect(moodRecordCreateSchema.parse({ energy: 5, note: '   ' }).note).toBeNull();
    expect(moodRecordCreateSchema.safeParse({ energy: 5, note: 'x'.repeat(501) }).success).toBe(
      false,
    );
    expect(moodRecordCreateSchema.safeParse({ energy: 5, note: 'x'.repeat(500) }).success).toBe(
      true,
    );
    expect(
      moodRecordCreateSchema.safeParse({ mood: 1, recordedAt: '2026-12-01T08:00:00+03:30' })
        .success,
    ).toBe(true);
  });

  it('an edit changes something; null clears a metric', () => {
    expect(moodRecordUpdateSchema.safeParse({}).success).toBe(false);
    expect(moodRecordUpdateSchema.parse({ mood: null })).toEqual({ mood: null });
    expect(moodRecordUpdateSchema.parse({ note: null })).toEqual({ note: null });
    expect(moodRecordUpdateSchema.parse({ note: '  ' })).toEqual({ note: null });
  });

  it('ranges are at most 366 days, from before to', () => {
    expect(wellbeingRangeQuerySchema.parse({})).toEqual({});
    expect(
      wellbeingRangeQuerySchema.safeParse({ from: '2026-01-01', to: '2027-01-01' }).success,
    ).toBe(true);
    expect(
      wellbeingRangeQuerySchema.safeParse({ from: '2026-01-01', to: '2027-01-02' }).success,
    ).toBe(false);
    expect(
      wellbeingRangeQuerySchema.safeParse({ from: '2026-01-02', to: '2026-01-01' }).success,
    ).toBe(false);
  });
});
