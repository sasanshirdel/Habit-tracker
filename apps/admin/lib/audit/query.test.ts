import { describe, expect, it } from 'vitest';
import { EMPTY_AUDIT_FILTERS, auditQuery, describeRecord, isValidActionFilter } from './query';

describe('audit viewer query', () => {
  it('sends only the limit without filters', () => {
    expect(auditQuery(EMPTY_AUDIT_FILTERS)).toEqual({
      limit: 50,
      cursor: undefined,
      action: undefined,
      outcome: undefined,
      from: undefined,
      to: undefined,
    });
  });

  it('turns UTC days into the API range [from, to) that includes the whole last day', () => {
    const query = auditQuery({ action: '', outcome: '', from: '2026-12-01', to: '2026-12-31' });
    expect(query.from).toBe('2026-12-01T00:00:00.000Z');
    expect(query.to).toBe('2027-01-01T00:00:00.000Z');
  });

  it('passes a valid action and outcome and the cursor', () => {
    const query = auditQuery(
      { action: ' admin.auth.login ', outcome: 'refused', from: '', to: '' },
      'abc',
      20,
    );
    expect(query).toMatchObject({
      action: 'admin.auth.login',
      outcome: 'refused',
      cursor: 'abc',
      limit: 20,
    });
  });

  it('drops an action the API would refuse', () => {
    expect(isValidActionFilter('admin.auth.login')).toBe(true);
    expect(isValidActionFilter('')).toBe(true);
    expect(isValidActionFilter('auth.login')).toBe(false);
    expect(isValidActionFilter('admin.Auth')).toBe(false);
    expect(auditQuery({ ...EMPTY_AUDIT_FILTERS, action: 'drop table' }).action).toBeUndefined();
  });

  it('describes flat records', () => {
    expect(describeRecord({ role: 'owner', count: 2, ok: true })).toBe(
      'role: owner, count: 2, ok: true',
    );
    expect(describeRecord(null)).toBe('');
  });
});
