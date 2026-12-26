'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { API_BASE, type ApiUser } from '@/lib/auth';

interface AuthContextType {
  user: ApiUser | null;
  loading: boolean;
  login: (user: ApiUser) => void;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<ApiUser | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let mounted = true;
    const checkSession = async () => {
      try {
        const res = await fetch(`${API_BASE}/auth/me`, { credentials: 'include' });
        if (!res.ok) throw new Error('Session expired');
        const u = (await res.json()) as ApiUser;
        if (mounted) setUser(u);
      } catch {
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

  const login = (u: ApiUser) => {
    setUser(u);
  };

  const logout = async () => {
    try {
      await fetch(`${API_BASE}/auth/logout`, { method: 'POST', credentials: 'include' });
    } catch {
      // Ignore logout errors; clear local state regardless.
    }
    setUser(null);
  };

  const value: AuthContextType = { user, loading, login, logout };

  return (
    <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}
