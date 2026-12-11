/**
 * Filters of the audit viewer → the query of `GET /admin/audit-events` (ADR-0087). Dates are whole
 * UTC days: `from` is the start of its day, `to` the start of the day after (the API's range is
 * `[from, to)`), so "to 2026-12-12" includes all of the 12th.
 */
export interface AuditFilters {
  action: string;
  outcome: '' | 'success' | 'refused';
  /** `YYYY-MM-DD` or empty. */
  from: string;
  /** `YYYY-MM-DD` or empty. */
  to: string;
}

export const EMPTY_AUDIT_FILTERS: AuditFilters = { action: '', outcome: '', from: '', to: '' };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ACTION = /^admin(\.[a-z][a-z0-9_]*){1,4}$/;

function nextDay(day: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString();
}

export function auditQuery(
  filters: AuditFilters,
  cursor?: string | null,
  limit = 50,
): Record<string, string | number | undefined> {
  const action = filters.action.trim();
  return {
    limit,
    cursor: cursor ?? undefined,
    action: ACTION.test(action) ? action : undefined,
    outcome: filters.outcome || undefined,
    from: DAY.test(filters.from) ? `${filters.from}T00:00:00.000Z` : undefined,
    to: DAY.test(filters.to) ? nextDay(filters.to) : undefined,
  };
}

/** Whether the typed action filter is usable (empty is fine: no filter). */
export function isValidActionFilter(action: string): boolean {
  return action.trim() === '' || ACTION.test(action.trim());
}

/** Flat details / before / after as `key: value` pairs (already redacted by the API). */
export function describeRecord(record: Record<string, unknown> | null): string {
  if (!record) return '';
  return Object.entries(record)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(', ');
}
