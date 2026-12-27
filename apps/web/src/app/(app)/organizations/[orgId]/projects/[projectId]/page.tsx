'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useParams } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { ProtectedRoute } from '@/components/ProtectedRoute';

export default function ProjectPage() {
  return (
    <ProtectedRoute>
      <ProjectContent />
    </ProtectedRoute>
  );
}

function ProjectContent() {
  const params = useParams();
  const orgId = params?.orgId as string;
  const projectId = params?.projectId as string;
  const router = useRouter();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    // Project detail endpoint: GET /organizations/:orgId/projects/:projectId
    fetch(`${process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'}/organizations/${orgId}/projects/${projectId}`, {
      credentials: 'include',
    })
      .then((res) => {
        if (!res.ok) throw new Error('Failed to load project');
        return res.json();
      })
      .then((data) => {
        if (mounted) {
          // Project data loaded; script/execution listing not yet supported by backend
          setLoading(false);
        }
      })
      .catch((err: Error) => {
        if (mounted) setError(err.message || 'Failed to load project');
      });
    return () => { mounted = false; };
  }, [orgId, projectId]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black dark:border-white"></div>
        <p className="mt-4 text-zinc-600 dark:text-zinc-400">Loading project...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-64 text-red-500">
        <p>{error}</p>
        <Link
          href={`/organizations/${orgId}`}
          className="mt-4 px-4 py-2 rounded bg-black text-white hover:bg-zinc-900 dark:bg-white dark:text-black"
        >
          Back to organization
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Project Details</h1>
          <p className="text-zinc-600 dark:text-zinc-400">
            Project ID: {projectId}
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            href={`/organizations/${orgId}`}
            className="px-4 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-sm"
          >
            Back to organization
          </Link>
          <Link
            href="/executions"
            className="px-4 py-2 rounded-lg bg-black text-white hover:bg-zinc-900 dark:bg-white dark:text-black text-sm"
          >
            View executions
          </Link>
        </div>
      </div>

      <div className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-6">
        <h2 className="text-lg font-bold mb-4">Project information</h2>
        <div className="grid gap-4 sm:grid-cols-2 text-sm">
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Organization</span>
            <span className="text-zinc-900 dark:text-zinc-100 font-mono">{orgId}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Project</span>
            <span className="text-zinc-900 dark:text-zinc-100 font-mono">{projectId}</span>
          </div>
        </div>

        <div className="mt-6">
          <h3 className="text-sm font-semibold text-zinc-600 dark:text-zinc-400 mb-2">Available actions</h3>
          <div className="flex gap-2">
            <Link
              href="/executions"
              className="px-4 py-2 rounded-lg bg-black text-white hover:bg-zinc-900 dark:bg-white dark:text-black text-sm"
            >
              View executions
            </Link>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-2">
              Script management and execution creation require additional backend endpoints (GET /scripts, POST /executions UI form).
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
