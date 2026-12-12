import { SYSTEM_MODULE_KEYS, type SystemStatusResponse } from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import { sections } from '@/lib/navigation/sections';
import {
  SYSTEM_STATUS_KEY,
  activeMaintenance,
  isModuleAvailable,
  maintenanceNotice,
  moduleForPath,
} from './status';

const allOn = Object.fromEntries(SYSTEM_MODULE_KEYS.map((k) => [k, true])) as Record<
  (typeof SYSTEM_MODULE_KEYS)[number],
  boolean
>;

function status(
  modules: Partial<typeof allOn> = {},
  maintenance: Partial<SystemStatusResponse['maintenance']> = {},
): SystemStatusResponse {
  return {
    modules: { ...allOn, ...modules },
    maintenance: {
      active: false,
      message: null,
      retryAfterSeconds: null,
      since: null,
      ...maintenance,
    },
  };
}

// P10-12 (ADR-0091): module switches and maintenance as the web app reads them.
describe('system status (web)', () => {
  it('uses the key the query client refreshes on 503 MAINTENANCE / FEATURE_UNAVAILABLE', () => {
    expect(SYSTEM_STATUS_KEY).toEqual(['system', 'status']);
  });

  it('maps app paths to optional modules; core pages map to none', () => {
    expect(moduleForPath('/goals')).toBe('goals');
    expect(moduleForPath('/goals/123')).toBe('goals');
    expect(moduleForPath('/coach')).toBe('ai_coach');
    expect(moduleForPath('/settings/ai')).toBe('ai_coach');
    expect(moduleForPath('/settings/wellbeing')).toBe('wellbeing');
    expect(moduleForPath('/inbox')).toBe('captures');
    expect(moduleForPath('/tasks/')).toBe('tasks');
    for (const core of [
      '/overview',
      '/habits',
      '/habits/1',
      '/settings',
      '/settings/privacy',
      '/notifications',
    ])
      expect(moduleForPath(core)).toBeNull();
    // Not fooled by a shared prefix.
    expect(moduleForPath('/goalsx')).toBeNull();
  });

  it('every navigation section is core or maps to a registry module', () => {
    const mapped = sections.map((s) => [s.key, moduleForPath(s.href)]);
    expect(mapped).toEqual([
      ['overview', null],
      ['habits', null],
      ['goals', 'goals'],
      ['tasks', 'tasks'],
      ['planner', 'planner'],
      ['focus', 'focus'],
      ['journal', 'journal'],
      ['insights', 'insights'],
      ['coach', 'ai_coach'],
      ['settings', null],
    ]);
  });

  it('treats an unknown status as available, never hides a core module', () => {
    expect(isModuleAvailable(undefined, 'goals')).toBe(true);
    expect(isModuleAvailable(status({ goals: false }), 'goals')).toBe(false);
    expect(isModuleAvailable(status({ goals: false }), 'tasks')).toBe(true);
    expect(isModuleAvailable(status({ goals: false }), null)).toBe(true);
  });

  it('reads maintenance and picks the notice in the reader’s language, else the other', () => {
    expect(activeMaintenance(undefined)).toBeNull();
    expect(activeMaintenance(status())).toBeNull();
    const m = activeMaintenance(
      status({}, { active: true, message: { en: 'Back soon', fa: null } }),
    )!;
    expect(m.active).toBe(true);
    expect(maintenanceNotice(m, 'en')).toEqual({ text: 'Back soon', lang: 'en' });
    expect(maintenanceNotice(m, 'fa')).toEqual({ text: 'Back soon', lang: 'en' });
    const both = { ...m, message: { en: 'Back soon', fa: 'به‌زودی' } };
    expect(maintenanceNotice(both, 'fa')).toEqual({ text: 'به‌زودی', lang: 'fa' });
    expect(maintenanceNotice({ ...m, message: null }, 'en')).toBeNull();
  });
});
