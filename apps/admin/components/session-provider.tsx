'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { adminApi, setUnauthenticatedListener } from '@/lib/api/admin-api';
import { SESSION_PATH } from '@/lib/api/client';
import { isApiError } from '@/lib/api/errors';
import type { AdminSession } from '@/lib/api/types';

export type SessionStatus = 'loading' | 'signed-out' | 'mfa-pending' | 'signed-in' | 'error';

interface SessionContextValue {
  status: SessionStatus;
  session: AdminSession | null;
  /** Re-reads `GET /admin/auth/session` (after sign-in, MFA, step-up, or a 401). */
  refresh: () => Promise<SessionStatus>;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function statusOf(session: AdminSession | null): SessionStatus {
  if (!session) return 'signed-out';
  return session.mfaVerified && session.admin ? 'signed-in' : 'mfa-pending';
}

/**
 * The admin session as the console knows it (P10-06): who is signed in, the role's permissions and
 * the step-up window — all from the API, UX only. Nothing is stored in the browser: a reload reads
 * the session again (the `__Host-admin_session` cookie is HttpOnly).
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<AdminSession | null>(null);
  const [status, setStatus] = useState<SessionStatus>('loading');

  const refresh = useCallback(async (): Promise<SessionStatus> => {
    try {
      const next = await adminApi.get<AdminSession>(SESSION_PATH);
      setSession(next);
      const nextStatus = statusOf(next);
      setStatus(nextStatus);
      return nextStatus;
    } catch (error) {
      if (isApiError(error) && error.code === 'UNAUTHENTICATED') {
        adminApi.remember(null);
        setSession(null);
        setStatus('signed-out');
        return 'signed-out';
      }
      setStatus('error');
      return 'error';
    }
  }, []);

  const signOut = useCallback(async () => {
    try {
      await adminApi.post(`/admin/auth/logout`);
    } finally {
      adminApi.remember(null);
      setSession(null);
      setStatus('signed-out');
    }
  }, []);

  useEffect(() => {
    // Initial read of the session (an external system), then on every 401 of another request.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the first state comes from the API
    void refresh();
    setUnauthenticatedListener(() => void refresh());
    return () => setUnauthenticatedListener(undefined);
  }, [refresh]);

  const value = useMemo(
    () => ({ status, session, refresh, signOut }),
    [status, session, refresh, signOut],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession outside <SessionProvider>');
  return value;
}
