'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '@/contexts/AuthContext';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { createOrganization, type Organization } from '@/lib/api';

export default function CreateOrganizationPage() {
  return (
    <ProtectedRoute>
      <CreateOrganizationContent />
    </ProtectedRoute>
  );
}

function CreateOrganizationContent() {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const { user } = useAuth();
  const router = useRouter();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const org: Organization = await createOrganization(name);
      router.replace(`/organizations/${org.id}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to create organization';
      setError(message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Create Organization</h1>
          <p className="text-zinc-600 dark:text-zinc-400">
            Create a new organization to manage your load tests.
          </p>
        </div>
        <Link
          href="/dashboard"
          className="px-4 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-sm"
        >
          Back to organizations
        </Link>
      </div>

      {error && (
        <div className="p-4 rounded-lg bg-red-50 text-red-700 text-sm dark:bg-red-900/20 dark:text-red-400">
          {error}
        </div>
      )}

      <div className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-6">
        <form onSubmit={handleSubmit} className="space-y-4 max-w-md">
          <div>
            <label htmlFor="org-name" className="block text-sm font-medium text-zinc-600 dark:text-zinc-400">
              Organization name
            </label>
            <input
              id="org-name"
              type="text"
              required
              minLength={2}
              maxLength={100}
              className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 px-3 py-2 text-black dark:text-white focus:outline-none focus:ring-2 focus:ring-black dark:focus:ring-white"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              A slug will be generated automatically from the name.
            </p>
          </div>
          <button
            type="submit"
            disabled={loading || !name.trim()}
            className="w-full flex justify-center py-2.5 px-4 rounded-md bg-black text-white font-medium disabled:opacity-50 transition-colors hover:bg-zinc-900 dark:bg-white dark:text-black dark:hover:bg-zinc-100"
          >
            {loading ? 'Creating...' : 'Create organization'}
          </button>
        </form>
      </div>
    </div>
  );
}
