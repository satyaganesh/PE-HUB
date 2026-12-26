'use client';

import { useEffect, useState } from 'react';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { apiJson } from '@/lib/auth';

interface Org {
  id: string;
  name: string;
  role: string;
}

export default function DashboardPage() {
  return (
    <ProtectedRoute>
      <DashboardContent />
    </ProtectedRoute>
  );
}

function DashboardContent() {
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    apiJson<Org[]>('/organizations')
      .then((data) => {
        if (mounted) setOrgs(data);
      })
      .catch((err: Error) => {
        if (mounted) setError(err.message || 'Failed to load organizations');
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  if (loading) return <div className="p-6">Loading organizations...</div>;
  if (error) return <div className="p-6 text-red-500">{error}</div>;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold">Organizations</h2>
        <p className="text-zinc-600 dark:text-zinc-400">
          Manage your load-testing organizations.
        </p>
      </div>
      {orgs.length === 0 ? (
        <div className="p-6 rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 text-zinc-600 dark:text-zinc-400">
          No organizations yet. Create one to get started.
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-3">
          {orgs.map((o) => (
            <div key={o.id} className="rounded-lg border p-4 bg-white dark:bg-zinc-900">
              <div className="font-semibold">{o.name}</div>
              <div className="text-sm text-muted-foreground mt-1">Role: {o.role}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
