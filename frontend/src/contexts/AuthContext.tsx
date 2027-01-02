import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import type { User } from '../types';

/** Permission keys come from the server (backend/src/security/permissions.ts); the UI only hides what the API would refuse anyway. */
/** The CRM sign-in page serves both: staff open the CRM, channel partners open /partner-portal. */
type LoginResult = { account: 'staff' } & Session | { account: 'partner' };
type Session = { user: User; permissions: string[]; projectIds: number[] | null };
type AuthValue = {
  user: User | null;
  permissions: string[];
  projectIds: number[] | null;
  /** A channel partner, not a staff member, is signed in on this browser. */
  partner: boolean;
  loading: boolean;
  can: (permission: string) => boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
};
const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [partner, setPartner] = useState(false);
  const [loading, setLoading] = useState(true);
  const refresh = async () => {
    try {
      setSession(await api<Session>('/auth/me'));
      setPartner(false);
    } catch {
      setSession(null);
      setPartner(await api('/partner-auth/me').then(() => true, () => false));
    } finally { setLoading(false); }
  };
  useEffect(() => { void refresh(); }, []);
  const login = async (email: string, password: string) => {
    const result = await api<LoginResult>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    setPartner(result.account === 'partner');
    setSession(result.account === 'staff' ? result : null);
  };
  const logout = async () => {
    try { await api('/auth/logout', { method: 'POST' }); } finally { setSession(null); }
  };
  const permissions = session?.permissions || [];
  const can = (permission: string) => permissions.includes(permission);
  return (
    <AuthContext.Provider value={{ user: session?.user || null, permissions, projectIds: session?.projectIds ?? null, partner, loading, can, login, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}
export const useAuth = () => { const ctx = useContext(AuthContext); if (!ctx) throw new Error('AuthProvider missing'); return ctx; };
