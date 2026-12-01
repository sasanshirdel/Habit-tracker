import { HttpStatus } from '@nestjs/common';
import {
  JOURNAL_LIMITS,
  type JournalCalendar,
  type JournalEntry,
  type JournalEntryList,
  type JournalTag,
  type JournalTagList,
} from '@habit/shared-types';
import { JOURNAL_VALIDATION_LIMITS } from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { isSensitiveKey } from '../../common/logging/redact.js';
import { toJournalApiError } from './journal-api.errors.js';
import {
  journalCalendarSchema,
  journalEntryListSchema,
  journalEntrySchema,
  journalTagListSchema,
  journalTagSchema,
} from './journal.schemas.js';
import { JournalNotFoundError, JournalWriteError } from './journal.service.js';

describe('journal (P5-03, ADR-0051)', () => {
  it('response schemas mirror @habit/shared-types; the limits agree', () => {
    expectTypeOf<z.output<typeof journalEntrySchema>>().toEqualTypeOf<JournalEntry>();
    expectTypeOf<z.output<typeof journalEntryListSchema>>().toEqualTypeOf<JournalEntryList>();
    expectTypeOf<z.output<typeof journalCalendarSchema>>().toEqualTypeOf<JournalCalendar>();
    expectTypeOf<z.output<typeof journalTagSchema>>().toEqualTypeOf<JournalTag>();
    expectTypeOf<z.output<typeof journalTagListSchema>>().toEqualTypeOf<JournalTagList>();
    for (const [key, value] of Object.entries(JOURNAL_VALIDATION_LIMITS)) {
      expect(JOURNAL_LIMITS[key as keyof typeof JOURNAL_LIMITS]).toBe(value);
    }
  });

  it('maps domain errors to the API envelope without echoing content', () => {
    const notFound = toJournalApiError(new JournalNotFoundError()) as ApiException;
    expect(notFound).toBeInstanceOf(ApiException);
    expect(notFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    const tag = toJournalApiError(new JournalNotFoundError('tag')) as ApiException;
    expect(tag.getStatus()).toBe(HttpStatus.NOT_FOUND);
    const conflict = toJournalApiError(
      new JournalWriteError('VERSION_CONFLICT', 'changed', { currentVersion: 3 }),
    ) as ApiException;
    expect(conflict.getStatus()).toBe(HttpStatus.CONFLICT);
    const other = new Error('x');
    expect(toJournalApiError(other)).toBe(other);
  });

  it('journal fields are redacted by key in every log line', () => {
    for (const key of [
      'body',
      'title',
      'mood',
      'journal',
      'journalEntry',
      'searchText',
      'search_text',
      'snippet',
      'q',
      'tags',
    ]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
  });
});
