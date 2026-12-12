import type { ReactNode } from 'react';
import { ConsoleShell } from '@/components/console-shell';

/** Signed-in pages: the session gate, the permission-gated navigation and the step-up prompt. */
export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return <ConsoleShell>{children}</ConsoleShell>;
}
