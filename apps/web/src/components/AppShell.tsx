'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import type { Organization } from '@/lib/api';
import { OrgSelector } from './OrgSelector';
import { UserMenu } from './UserMenu';

interface NavItem {
  href: string;
  label: string;
}

const NAV_ITEMS: NavItem[] = [
  { href: '/dashboard', label: 'Dashboard' },
  { href: '/executions', label: 'Executions' },
];

export function AppShellLayout({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const [currentOrg, setCurrentOrg] = useState<Organization | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(typeof window === 'undefined' ? false : window.innerWidth >= 768);

  const handleOrgSelect = useCallback((org: Organization) => {
    setCurrentOrg(org);
  }, []);

  const handleLogout = useCallback(async () => {
    await logout();
    router.push('/');
  }, [logout, router]);

  return (
    <div className="flex h-screen bg-zinc-50 dark:bg-black text-black dark:text-zinc-50 font-sans">
      {/* Mobile sidebar overlay */}
      {sidebarOpen && typeof window !== 'undefined' && window.innerWidth < 768 && (
        <div
          className="fixed inset-0 z-40 bg-black/50 md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={`w-64 border-r border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 flex-shrink-0 flex flex-col transition-transform duration-300 ${
          typeof window !== 'undefined' && window.innerWidth < 768
            ? (sidebarOpen ? 'translate-x-0' : '-translate-x-full')
            : ''
        } md:translate-x-0`}
      >
        <div className="p-6 flex items-center gap-2">
          <Link href="/dashboard" className="flex items-center gap-2">
            <span className="w-8 h-8 rounded bg-black dark:bg-white flex items-center justify-center text-white dark:text-black">
              P
            </span>
            <span className="text-xl font-bold">PerfHub</span>
          </Link>
        </div>

        <OrgSelector onSelect={handleOrgSelect} currentOrg={currentOrg} />

        <nav className="p-4 space-y-1">
          {NAV_ITEMS.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className={`flex items-center gap-3 px-3 py-2 rounded-lg transition-colors ${
                pathname === item.href
                  ? 'bg-black/5 text-zinc-900 dark:bg-white/10 dark:text-white'
                  : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
            >
              {item.label}
            </Link>
          ))}
        </nav>

        <div className="mt-auto p-4 border-t border-zinc-200 dark:border-zinc-800">
          <button
            onClick={handleLogout}
            className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 16l4-4m0 0l-4-4m4 4H7" />
            </svg>
            Sign out
          </button>
        </div>
      </aside>

      {/* Mobile hamburger */}
      <button
        className="md:hidden p-2 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-800 rounded-lg"
        onClick={() => setSidebarOpen(true)}
      >
        <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 6h16M4 12h16m-7 6h7" />
        </svg>
      </button>

      <main className="flex-1 overflow-y-auto">
        <header className="sticky top-0 z-20 flex items-center justify-between px-6 py-4 border-b border-zinc-200 dark:border-zinc-800 bg-white/80 dark:bg-black/80 backdrop-blur-sm">
          <div className="flex items-center gap-4">
            <h1 className="text-xl font-bold">{user?.name ?? 'Dashboard'}</h1>
          </div>
          <div className="flex items-center gap-3">
            <UserMenu user={user} />
          </div>
        </header>
        <div className="p-6">{children}</div>
      </main>
    </div>
  );
}
