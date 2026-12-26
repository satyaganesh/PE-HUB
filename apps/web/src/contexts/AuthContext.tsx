'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { getToken, setToken, removeToken, API_BASE, type ApiUser } from '@/lib/auth';

interface AuthContextType {
  user: ApiUser | null;
  token: string | null;
  loading: boolean;
  login: (token: string, user: ApiUser) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<ApiUser | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    const checkSession = async () => {
      const token = getToken();
      if (!token) {
        if (mounted) {
          setUser(null);
          setLoading(false);
        }
        return;
      }
      try {
        const u = await (await fetch(`${API_BASE}/auth/me`, {
          headers: { Authorization: `Bearer ${token}` },
          credentials: 'include',
        }).then(async (r) => {
          if (!r.ok) throw new Error('Session expired');
          return (await r.json()) as ApiUser;
        })) as ApiUser;
        if (mounted) setUser(u);
      } catch {
        removeToken();
        if (mounted) setUser(null);
      } finally {
        if (mounted) setLoading(false);
      }
    };
    checkSession();
    return () => {
      mounted = false;
    };
  }, []);

  const login = (token: string, u: ApiUser) => {
    setToken(token, 15 * 60);
    setUser(u);
  };

  const logout = async () => {
    try {
      const t = getToken();
      if (t) {
        await fetch(`${API_BASE}/auth/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${t}` },
          credentials: 'include',
        });
      }
    } catch {
      // Ignore logout errors; clear local state regardless.
    }
    removeToken();
    setUser(null);
  };

  const value: AuthContextType = { user, token: getToken(), loading, login, logout };

  return (
    <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}
