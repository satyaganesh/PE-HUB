'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useParams } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { getOrganization, type Organization } from '@/lib/api';
import { listProjects, type Project } from '@/lib/api';
import { createProject } from '@/lib/api';

export default function OrganizationPage() {
  return (
    <ProtectedRoute>
      <OrganizationContent />
    </ProtectedRoute>
  );
}

function OrganizationContent() {
  const params = useParams();
  const orgId = params?.id as string;
  const router = useRouter();
  const { user } = useAuth();

  const [org, setOrg] = useState<Organization | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [newProjectName, setNewProjectName] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    getOrganization(orgId)
      .then((data) => {
        if (mounted) setOrg(data);
      })
      .catch((err: Error) => {
        if (mounted) setError(err.message || 'Failed to load organization');
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => { mounted = false; };
  }, [orgId]);

  useEffect(() => {
    if (!org) return;
    let mounted = true;
    listProjects(orgId)
      .then((data) => {
        if (mounted) setProjects(data);
      })
      .catch((err: Error) => {
        if (mounted) setError(err.message || 'Failed to load projects');
      });
    return () => { mounted = false; };
  }, [orgId, org]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setProjectError('');
    if (!org) return;
    try {
      await createProject(org.id, newProjectName.trim());
      setNewProjectName('');
      const updated = await listProjects(org.id);
      setProjects(updated);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to create project';
      setProjectError(message);
    }
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black dark:border-white"></div>
        <p className="mt-4 text-zinc-600 dark:text-zinc-400">Loading organization...</p>
      </div>
    );
  }

  if (error || !org) {
    return (
      <div className="flex flex-col items-center justify-center h-64 text-red-500">
        <p>{error || 'Organization not found'}</p>
        <Link
          href="/dashboard"
          className="mt-4 px-4 py-2 rounded bg-black text-white hover:bg-zinc-900 dark:bg-white dark:text-black"
        >
          Back to organizations
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">{org.name}</h1>
          <p className="text-zinc-600 dark:text-zinc-400">
            Slug: {org.slug} &bull; Role: {org.role}
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            href="/dashboard"
            className="px-4 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-sm"
          >
            Back to organizations
          </Link>
        </div>
      </div>

      {/* Organization info card */}
      <div className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-6">
        <h2 className="text-lg font-bold mb-4">Organization details</h2>
        <div className="grid gap-4 sm:grid-cols-2 text-sm">
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Name</span>
            <span className="text-zinc-900 dark:text-zinc-100">{org.name}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Slug</span>
            <span className="text-zinc-900 dark:text-zinc-100 font-mono">{org.slug}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Role</span>
            <span className="text-zinc-900 dark:text-zinc-100">{org.role}</span>
          </div>
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Created</span>
            <span className="text-zinc-900 dark:text-zinc-100">{new Date(org.createdAt).toLocaleString()}</span>
          </div>
        </div>
      </div>

      {/* Projects section */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold">Projects</h2>
          <p className="text-zinc-600 dark:text-zinc-400">
            Manage projects within {org.name}.
          </p>
        </div>
      </div>

      {projectError && (
        <div className="p-4 rounded-lg bg-red-50 text-red-700 text-sm dark:bg-red-900/20 dark:text-red-400">
          {projectError}
        </div>
      )}

      <div className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-6">
        <form onSubmit={handleCreateProject} className="space-y-4 max-w-md">
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="Project name"
              required
              minLength={2}
              maxLength={100}
              className="flex-1 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 px-3 py-2 text-black dark:text-white focus:outline-none focus:ring-2 focus:ring-black dark:focus:ring-white"
              value={newProjectName}
              onChange={(e) => setNewProjectName(e.target.value)}
            />
            <button
              type="submit"
              disabled={!newProjectName.trim()}
              className="px-4 py-2 rounded-md bg-black text-white font-medium disabled:opacity-50 transition-colors hover:bg-zinc-900 dark:bg-white dark:text-black dark:hover:bg-zinc-100"
            >
              Create
            </button>
          </div>
        </form>

        {projects.length === 0 ? (
          <div className="mt-6 flex flex-col items-center justify-center py-8">
            <div className="w-12 h-12 rounded-full bg-zinc-200 dark:bg-zinc-800 flex items-center justify-center text-zinc-500 dark:text-zinc-500 mb-3">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M3 10h18M3 14h18m-9-4v8m-7 0h14a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 012 2h9a2 2 0 012 2" />
              </svg>
            </div>
            <h3 className="text-lg font-bold text-zinc-900 dark:text-zinc-100">No projects yet</h3>
            <p className="mt-2 text-zinc-600 dark:text-zinc-400">
              Create a project to get started with load testing.
            </p>
          </div>
        ) : (
          <div className="mt-6 grid gap-4 md:grid-cols-3 lg:grid-cols-4">
            {projects.map((p) => (
              <Link
                key={p.id}
                href={`/organizations/${orgId}/projects/${p.id}`}
                className="group rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-5 hover:border-black/50 dark:hover:border-white/30 transition-colors"
              >
                <div className="w-8 h-8 rounded-full bg-black/5 dark:bg-white/10 flex items-center justify-center text-black dark:text-white group-hover:bg-black dark:group-hover:bg-white group-hover:text-white dark:group-hover:text-black mb-3">
                  {p.name.charAt(0).toUpperCase()}
                </div>
                <h3 className="font-semibold text-zinc-900 dark:text-zinc-100 group-hover:text-black dark:group-hover:text-white">{p.name}</h3>
                <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{p.description ?? 'No description'}</p>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
