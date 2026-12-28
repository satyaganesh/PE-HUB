'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { listExecutions, type ExecutionListResponse, type Execution } from '@/lib/api';

const STATUS_COLORS: Record<string, string> = {
  CREATED: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
  VALIDATING: 'bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-zinc-300',
  QUEUED: 'bg-yellow-100 dark:bg-yellow-900 text-yellow-700 dark:text-zinc-300',
  STARTING: 'bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-zinc-300',
  RUNNING: 'bg-green-100 dark:bg-green-900 text-green-700 dark:text-zinc-300',
  STOPPING: 'bg-orange-100 dark:bg-orange-900 text-orange-700 dark:text-zinc-300',
  COMPLETED: 'bg-emerald-100 dark:bg-emerald-900 text-emerald-700 dark:text-zinc-300',
  FAILED: 'bg-red-100 dark:bg-red-900 text-red-700 dark:text-zinc-300',
  CANCELLED: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
  TIMED_OUT: 'bg-orange-100 dark:bg-orange-900 text-orange-700 dark:text-zinc-300',
};

const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT']);

export default function ExecutionsPage() {
  return (
    <ProtectedRoute>
      <ExecutionsContent />
    </ProtectedRoute>
  );
}

function ExecutionsContent() {
  const [executions, setExecutions] = useState<Execution[]>([]);
  const [meta, setMeta] = useState<{ total: number; page: number; limit: number; totalPages: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const executionsRef = useRef<Execution[]>([]);

  useEffect(() => {
    let cancelled = false;

    async function fetchList() {
      try {
        const data: ExecutionListResponse = await listExecutions({ page, limit: 20 });
        if (cancelled) return;
        setExecutions(data.data);
        setMeta(data.meta);
        executionsRef.current = data.data;
      } catch (err: unknown) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load executions');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    fetchList();

    // Poll non-terminal executions every 5 seconds
    const timer = setInterval(() => {
      if (cancelled) return;
      const hasNonTerminal = executionsRef.current.some((e) => !TERMINAL_STATUSES.has(e.status));
      if (hasNonTerminal) fetchList();
    }, 5000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [page]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black dark:border-white"></div>
        <p className="mt-4 text-zinc-600 dark:text-zinc-400">Loading executions...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-64 text-red-500">
        <p>{error}</p>
      </div>
    );
  }

  const isTerminal = (status: string) => TERMINAL_STATUSES.has(status);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Executions</h1>
          <p className="text-zinc-600 dark:text-zinc-400">
            Monitor and manage your load test executions.
          </p>
        </div>
      </div>

      {executions.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-12">
          <div className="w-16 h-16 rounded-full bg-zinc-200 dark:bg-zinc-800 flex items-center justify-center text-zinc-500 dark:text-zinc-500 mb-4">
            <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 10V3L4 14h7v7l9-11h-7z" />
            </svg>
          </div>
          <h2 className="text-xl font-bold text-zinc-900 dark:text-zinc-100">No executions yet</h2>
          <p className="mt-2 text-zinc-600 dark:text-zinc-400">
            Run your first load test to see executions here.
          </p>
        </div>
      ) : (
        <>
          <div className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 overflow-hidden">
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800">
                  <th className="px-4 py-3 text-sm font-semibold text-zinc-600 dark:text-zinc-400">ID</th>
                  <th className="px-4 py-3 text-sm font-semibold text-zinc-600 dark:text-zinc-400">Status</th>
                  <th className="px-4 py-3 text-sm font-semibold text-zinc-600 dark:text-zinc-400">Executor</th>
                  <th className="px-4 py-3 text-sm font-semibold text-zinc-600 dark:text-zinc-400">Duration</th>
                  <th className="px-4 py-3 text-sm font-semibold text-zinc-600 dark:text-zinc-400">Submitted</th>
                  <th className="px-4 py-3 text-sm font-semibold text-zinc-600 dark:text-zinc-400">Failure</th>
                  <th className="px-4 py-3 text-sm font-semibold text-zinc-600 dark:text-zinc-400">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-700">
                {executions.map((e) => (
                  <tr key={e.id} className="hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                    <td className="px-4 py-3 text-sm font-mono text-zinc-900 dark:text-zinc-100 truncate max-w-xs">
                      <Link href={`/executions/${e.id}`} className="hover:underline">
                        {e.id}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-sm">
                      <span
                        className={`px-2 py-1 rounded-full text-xs font-medium ${
                          STATUS_COLORS[e.status] ?? STATUS_COLORS.CREATED
                        } ${isTerminal(e.status) ? 'animate-none' : 'animate-pulse'}`}
                      >
                        {e.status}
                      </span>
                      {e.failureCode && (
                        <span className="ml-2 text-xs text-red-600 dark:text-red-400 font-mono">
                          {e.failureCode}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-zinc-600 dark:text-zinc-400">
                      {e.executorType} {e.executorVersion}
                    </td>
                    <td className="px-4 py-3 text-sm text-zinc-600 dark:text-zinc-400">
                      {e.durationSeconds}s
                    </td>
                    <td className="px-4 py-3 text-sm text-zinc-600 dark:text-zinc-400">
                      {new Date(e.submittedAt).toLocaleString()}
                    </td>
                    <td className="px-4 py-3 text-sm text-zinc-600 dark:text-zinc-400">
                      {e.failureMessage ? e.failureMessage.slice(0, 60) : '-'}
                    </td>
                    <td className="px-4 py-3 text-sm">
                      <Link
                        href={`/executions/${e.id}`}
                        className="text-zinc-600 dark:text-zinc-400 hover:text-black dark:hover:text-white"
                      >
                        View
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {meta && meta.totalPages > 1 && (
            <div className="flex items-center justify-between px-4 py-3 text-sm text-zinc-600 dark:text-zinc-400">
              <div className="text-zinc-500 dark:text-zinc-500">
                Page {meta.page} of {meta.totalPages} ({meta.total} executions)
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setPage((p) => Math.max(p - 1, 1))}
                  disabled={page === 1}
                  className="px-3 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-black dark:text-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-zinc-100 dark:hover:bg-zinc-700"
                >
                  Previous
                </button>
                <button
                  onClick={() => setPage((p) => Math.min(p + 1, meta.totalPages))}
                  disabled={page === meta.totalPages}
                  className="px-3 py-1 rounded border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-black dark:text-white disabled:opacity-50 disabled:cursor-not-allowed hover:bg-zinc-100 dark:hover:bg-zinc-700"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
