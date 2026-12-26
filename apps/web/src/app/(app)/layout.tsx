'use client';

import { AppShellLayout as AppShell } from '@/components/AppShell';

export const dynamic = 'force-dynamic';

export default function AppShellLayout({ children }: { children: React.ReactNode }) {
  return <AppShell>{children}</AppShell>;
}
