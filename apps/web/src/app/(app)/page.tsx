'use client';
import { useEffect, useState } from 'react';

export default function DashboardPage() {
  const [orgs, setOrgs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const token = localStorage.getItem('accessToken');
    fetch('http://localhost:3001/organizations', { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then((r) => { if (!r.ok) throw new Error('Failed to load'); return r.json(); })
      .then(setOrgs)
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="p-6">Loading...</div>;
  if (error) return <div className="p-6 text-red-500">{error}</div>;
  if (orgs.length === 0) return <div className="p-6">No organizations yet. Create one to get started.</div>;

  return (
    <div className="p-6 space-y-4">
      <h1 className="text-2xl font-bold">Dashboard</h1>
      <div className="grid gap-4 md:grid-cols-3">
        {orgs.map((o) => (
          <div key={o.id} className="rounded-lg border p-4">
            <div className="font-semibold">{o.name}</div>
            <div className="text-sm text-muted-foreground">Role: {o.role}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
