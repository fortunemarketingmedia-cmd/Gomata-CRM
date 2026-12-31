import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import type { User } from '../types';

/** Permission keys come from the server (backend/src/security/permissions.ts); the UI only hides what the API would refuse anyway. */
type Session = { user: User; permissions: string[]; projectIds: number[] | null };
type AuthValue = {
  user: User | null;
  permissions: string[];
  projectIds: number[] | null;
  loading: boolean;
  can: (permission: string) => boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
};
const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = async () => {
    try { setSession(await api<Session>('/auth/me')); } catch { setSession(null); } finally { setLoading(false); }
  };
  useEffect(() => { void refresh(); }, []);
  const login = async (email: string, password: string) => {
    setSession(await api<Session>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }));
  };
  const logout = async () => {
    try { await api('/auth/logout', { method: 'POST' }); } finally { setSession(null); }
  };
  const permissions = session?.permissions || [];
  const can = (permission: string) => permissions.includes(permission);
  return (
    <AuthContext.Provider value={{ user: session?.user || null, permissions, projectIds: session?.projectIds ?? null, loading, can, login, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}
export const useAuth = () => { const ctx = useContext(AuthContext); if (!ctx) throw new Error('AuthProvider missing'); return ctx; };
