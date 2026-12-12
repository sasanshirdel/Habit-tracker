import { describe, expect, it } from 'vitest';
import {
  API_ERROR_CODES,
  OPTIONAL_SYSTEM_MODULE_KEYS,
  SYSTEM_MODULES,
  SYSTEM_MODULE_KEYS,
  isCoreSystemModule,
  isSystemModuleKey,
} from './index.js';

// P10-12 (ADR-0091): the module registry is pinned — a change here is a product decision
// (ROADMAP decision #81), not a refactor.
describe('system module registry', () => {
  it('core modules are exactly habits, check-ins, reminders and account', () => {
    expect(SYSTEM_MODULE_KEYS.filter(isCoreSystemModule)).toEqual([
      'habits',
      'check_ins',
      'reminders',
      'account',
    ]);
  });

  it('every optional module defaults to on', () => {
    expect(OPTIONAL_SYSTEM_MODULE_KEYS).toEqual([
      'goals',
      'tasks',
      'planner',
      'focus',
      'journal',
      'captures',
      'reviews',
      'wellbeing',
      'insights',
      'recommendations',
      'ai_coach',
      'payments',
    ]);
    for (const key of SYSTEM_MODULE_KEYS) expect(SYSTEM_MODULES[key].defaultEnabled).toBe(true);
  });

  it('keys are short snake case and unknown keys are rejected', () => {
    for (const key of SYSTEM_MODULE_KEYS) expect(key).toMatch(/^[a-z][a-z_]{1,39}$/);
    expect(isSystemModuleKey('goals')).toBe(true);
    expect(isSystemModuleKey('toString')).toBe(false);
    expect(isSystemModuleKey('GOALS')).toBe(false);
    expect(isSystemModuleKey(undefined)).toBe(false);
  });

  it('declares the module and maintenance error codes', () => {
    expect(API_ERROR_CODES).toEqual(
      expect.arrayContaining(['FEATURE_UNAVAILABLE', 'MAINTENANCE', 'SYSTEM_MODULE_LOCKED']),
    );
  });
});
