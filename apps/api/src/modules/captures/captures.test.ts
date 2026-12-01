import { HttpStatus } from '@nestjs/common';
import {
  CAPTURE_LIMITS,
  type Capture,
  type CaptureConversion,
  type CaptureList,
} from '@habit/shared-types';
import { CAPTURE_VALIDATION_LIMITS } from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { isSensitiveKey, redact } from '../../common/logging/redact.js';
import { CaptureNotFoundError, CaptureWriteError } from './capture.service.js';
import { toCaptureApiError } from './captures-api.errors.js';
import { captureConversionSchema, captureListSchema, captureSchema } from './captures.schemas.js';

describe('captures (P5-04, ADR-0052)', () => {
  it('response schemas mirror @habit/shared-types; the limits agree', () => {
    expectTypeOf<z.output<typeof captureSchema>>().toEqualTypeOf<Capture>();
    expectTypeOf<z.output<typeof captureListSchema>>().toEqualTypeOf<CaptureList>();
    expectTypeOf<z.output<typeof captureConversionSchema>>().toEqualTypeOf<CaptureConversion>();
    for (const [key, value] of Object.entries(CAPTURE_VALIDATION_LIMITS)) {
      expect(CAPTURE_LIMITS[key as keyof typeof CAPTURE_LIMITS]).toBe(value);
    }
  });

  it('maps domain errors to the API envelope without echoing content', () => {
    const notFound = toCaptureApiError(new CaptureNotFoundError()) as ApiException;
    expect(notFound).toBeInstanceOf(ApiException);
    expect(notFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    const conflict = toCaptureApiError(
      new CaptureWriteError('CONFLICT', 'not in inbox', { reason: 'not_in_inbox' }),
    ) as ApiException;
    expect(conflict.getStatus()).toBe(HttpStatus.CONFLICT);
    const other = new Error('x');
    expect(toCaptureApiError(other)).toBe(other);
  });

  it('capture text is redacted by key in every log line', () => {
    for (const key of ['text', 'capture', 'captures', 'captureText', 'capture_text', 'draft']) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
    expect(
      JSON.stringify(redact({ capture: { text: 'capture-secret' } }, { includeMessages: false })),
    ).not.toContain('capture-secret');
  });
});
