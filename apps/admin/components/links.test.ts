import { describe, expect, it, vi } from 'vitest';
import { enrolmentLink } from './admins';
import { tokenFromHash } from './enrolment';

vi.mock('@/lib/api/admin-api', () => ({ adminApi: {} }));
vi.mock('@/lib/i18n/navigation', () => ({ Link: () => null }));

const token = 'A'.repeat(43);

describe('enrolment links', () => {
  it('put the token in the fragment, never in the query', () => {
    const link = enrolmentLink('https://admin.example.com', 'fa', token);
    expect(link).toBe(`https://admin.example.com/fa/enrol#token=${token}`);
    expect(new URL(link).search).toBe('');
  });

  it('read a well-formed token from the fragment only', () => {
    expect(tokenFromHash(`#token=${token}`)).toBe(token);
    expect(tokenFromHash('#token=short')).toBe('');
    expect(tokenFromHash('#token=<script>')).toBe('');
    expect(tokenFromHash('')).toBe('');
  });
});
