'use client';

import type { SystemModuleKey } from '@habit/shared-types';
import type { ReactNode } from 'react';
import { isModuleAvailable } from '@/lib/system/status';
import { useSystemStatus } from './system-status-provider';

/**
 * Renders `children` only while `module` is available (backlog P10-12, ADR-0091): entry points of
 * an optional module (a settings link, a widget) disappear when an operator switches it off.
 * UX only — the API refuses the module's requests regardless.
 */
export function ModuleVisible({
  module,
  children,
}: {
  module: SystemModuleKey;
  children: ReactNode;
}) {
  const { status } = useSystemStatus();
  return isModuleAvailable(status, module) ? children : null;
}
