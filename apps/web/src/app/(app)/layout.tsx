'use client';

import Link from 'next/link';
import { useAuth } from '@/contexts/AuthContext';

export default function AppShellLayout({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();

  return (
    <div className="flex h-screen bg-zinc-50 dark:bg-black text-black dark:text-zinc-50 font-sans">
      <aside className="w-64 border-r border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex-shrink-0">
        <div className="p-6">
          <Link href="/dashboard" className="text-xl font-bold">PerfHub</Link>
        </div>
        <nav className="p-4 space-y-1">
          <Link
            href="/dashboard"
            className="flex items-center gap-3 px-3 py-2 rounded-lg bg-black/5 text-zinc-700 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-800"
          >
            Dashboard
          </Link>
        </nav>
        <div className="mt-auto p-4 border-t border-zinc-200 dark:border-zinc-800">
          <button
            onClick={logout}
            className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20"
          >
            Sign out
          </button>
        </div>
      </aside>
      <main className="flex-1 overflow-y-auto p-6">
        <header className="flex items-center justify-between mb-6">
          <h1 className="text-2xl font-bold">{user?.name ?? 'Dashboard'}</h1>
          <div className="text-sm text-zinc-500">{user?.email}</div>
        </header>
        {children}
      </main>
    </div>
  );
}
