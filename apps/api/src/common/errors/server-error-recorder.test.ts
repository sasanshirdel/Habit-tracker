import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { AllExceptionsFilter } from './all-exceptions.filter.js';
import { ApiException } from './api-exception.js';
import { routeTemplateOf, serverErrorEventOf } from './server-error-recorder.js';

const RID = 'req-0123456789abcdef';

describe('server error events (P10-12 part 2, ADR-0093)', () => {
  it('reduces an unexpected error to identifiers only', () => {
    const error = new TypeError('cannot read sara@example.com of undefined');
    const event = serverErrorEventOf(
      error,
      { method: 'post', baseUrl: '', route: { path: '/api/v1/habits/:id' } },
      { status: 500, code: 'INTERNAL_ERROR' },
      RID,
    );
    expect(event).toEqual({
      requestId: RID,
      method: 'POST',
      route: '/api/v1/habits/:id',
      status: 500,
      code: 'INTERNAL_ERROR',
      errorClass: 'TypeError',
      errorCode: null,
    });
    expect(JSON.stringify(event)).not.toContain('sara');
  });

  it('keeps an identifier-like driver code and drops anything else', () => {
    const withCode = Object.assign(new Error('x'), { code: 'P2034' });
    expect(
      serverErrorEventOf(withCode, {}, { status: 500, code: 'INTERNAL_ERROR' }, RID),
    ).toMatchObject({
      errorCode: 'P2034',
      route: null,
      method: 'OTHER',
    });
    const badCode = Object.assign(new Error('x'), { code: 'user a@b.c failed' });
    expect(
      serverErrorEventOf(badCode, {}, { status: 500, code: 'INTERNAL_ERROR' }, RID)?.errorCode,
    ).toBeNull();
    expect(
      serverErrorEventOf('boom', {}, { status: 500, code: 'INTERNAL_ERROR' }, RID),
    ).toMatchObject({
      errorClass: null,
      errorCode: null,
    });
  });

  it('never stores a concrete URL: only the matched template', () => {
    expect(routeTemplateOf({ route: { path: '/api/v1/x/:id' } })).toBe('/api/v1/x/:id');
    expect(routeTemplateOf({ route: { path: '/api/v1/x?email=a@b.c' } })).toBeNull();
    expect(routeTemplateOf({ route: { path: /regex/ } })).toBeNull();
    expect(routeTemplateOf({})).toBeNull();
  });

  it('ignores non-5xx statuses and unusable request ids', () => {
    expect(serverErrorEventOf(new Error(), {}, { status: 404, code: 'NOT_FOUND' }, RID)).toBeNull();
    expect(
      serverErrorEventOf(new Error(), {}, { status: 500, code: 'INTERNAL_ERROR' }, 'a b'),
    ).toBeNull();
  });

  describe('the global filter', () => {
    function host(req: object) {
      return {
        switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
      } as never;
    }
    const adapterHost = {
      httpAdapter: { isHeadersSent: () => false, setHeader: vi.fn(), reply: vi.fn() },
    } as never;
    const quiet = (filter: AllExceptionsFilter) => {
      (filter as unknown as { logger: { error: () => void } }).logger = { error: () => undefined };
      return filter;
    };

    it('hands unexpected 5xx to the recorder, not client errors or known states', () => {
      const record = vi.fn();
      const filter = quiet(new AllExceptionsFilter(adapterHost, { record }));
      const req = { requestId: RID, method: 'GET', route: { path: '/api/v1/a' } };
      filter.catch(new Error('boom'), host(req));
      filter.catch(new HttpException('nope', 404), host(req));
      filter.catch(new ApiException(503, 'NOT_READY', 'Service not ready.'), host(req));
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0]![0]).toMatchObject({ route: '/api/v1/a', errorClass: 'Error' });
    });

    it('a failing recorder never changes the response', () => {
      const reply = vi.fn();
      const filter = quiet(
        new AllExceptionsFilter(
          { httpAdapter: { isHeadersSent: () => false, setHeader: vi.fn(), reply } } as never,
          {
            record: () => {
              throw new Error('db down');
            },
          },
        ),
      );
      filter.catch(new Error('boom'), host({ requestId: RID, method: 'GET' }));
      expect(reply).toHaveBeenCalledWith(
        expect.anything(),
        { error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', requestId: RID } },
        500,
      );
    });
  });
});
