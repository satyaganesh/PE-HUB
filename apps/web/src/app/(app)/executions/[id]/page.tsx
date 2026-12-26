'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { getExecution, type Execution } from '@/lib/api';
import { useParams } from 'next/navigation';

const STATUS_COLORS: Record<string, string> = {
  CREATED: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
  VALIDATING: 'bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300',
  QUEUED: 'bg-yellow-100 dark:bg-yellow-900 text-yellow-700 dark:text-yellow-300',
  STARTING: 'bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300',
  RUNNING: 'bg-green-100 dark:bg-green-900 text-green-700 dark:text-green-300',
  STOPPING: 'bg-orange-100 dark:bg-orange-900 text-orange-700 dark:text-orange-300',
  COMPLETED: 'bg-emerald-100 dark:bg-emerald-900 text-emerald-700 dark:text-emerald-300',
  FAILED: 'bg-red-100 dark:bg-red-900 text-red-700 dark:text-red-300',
  CANCELLED: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300',
  TIMED_OUT: 'bg-orange-100 dark:bg-orange-900 text-orange-700 dark:text-orange-300',
};

const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT']);

export default function ExecutionDetailPage() {
  const params = useParams();
  const id = params?.id as string;
  return (
    <ProtectedRoute>
      <ExecutionDetailContent id={id} />
    </ProtectedRoute>
  );
}

function ExecutionDetailContent({ id }: { id: string }) {
  const [execution, setExecution] = useState<Execution | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pollTimer, setPollTimer] = useState<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let mounted = true;

    const load = async () => {
      try {
        const exec = await getExecution(id);
        if (mounted) setExecution(exec);
      } catch (err: unknown) {
        if (mounted) setError(err instanceof Error ? err.message : 'Failed to load execution');
      } finally {
        if (mounted) setLoading(false);
      }
    };

    load();

    const timer = setInterval(() => {
      if (!mounted) return;
      if (execution && !TERMINAL_STATUSES.has(execution.status)) {
        getExecution(id)
          .then((updated) => {
            if (mounted && updated.status !== execution.status) {
              setExecution(updated);
            }
          })
          .catch(() => {});
      }
    }, 5000);

    return () => {
      mounted = false;
      if (timer) clearInterval(timer);
    };
  }, [id, execution?.status]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black dark:border-white"></div>
        <p className="mt-4 text-zinc-600 dark:text-zinc-400">Loading execution...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-64 text-red-500">
        <p>{error}</p>
        <Link
          href="/executions"
          className="mt-4 px-4 py-2 rounded bg-black text-white hover:bg-zinc-900 dark:bg-white dark:text-black"
        >
          Back to executions
        </Link>
      </div>
    );
  }

  if (!execution) {
    return (
      <div className="flex flex-col items-center justify-center h-64 text-zinc-500">
        <p>Execution not found</p>
      </div>
    );
  }

  const isTerminal = TERMINAL_STATUSES.has(execution.status);
  const statusColor = STATUS_COLORS[execution.status] ?? STATUS_COLORS.CREATED;
  const hasUncertainTermination =
    execution.failureCode === 'execution_termination_unknown' ||
    execution.failureCode === 'execution_timeout';

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Execution {id}</h1>
          <p className="text-zinc-600 dark:text-zinc-400">
            Load test execution details and status
          </p>
        </div>
        <Link
          href="/executions"
          className="px-4 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
        >
          Back to list
        </Link>
      </div>

      {/* Status header */}
      <div className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold">Status</h2>
            <p className="text-sm text-zinc-600 dark:text-zinc-400">
              Current execution state
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`px-3 py-1.5 rounded-full text-sm font-medium ${statusColor}`}
            >
              {execution.status}
              {hasUncertainTermination && (
                <span className="ml-2 text-xs bg-amber-100 dark:bg-amber-900 text-amber-700 dark:text-amber-300 px-2 py-0.5 rounded">
                  UNCERTAIN
                </span>
              )}
            </span>
            {execution.failureCode && !hasUncertainTermination && (
              <span className="px-3 py-1.5 rounded-full bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 text-xs font-mono">
                {execution.failureCode}
              </span>
            )}
          </div>
        </div>

        {execution.failureMessage && (
          <div className="mt-4 p-3 rounded bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800">
            <h3 className="text-sm font-semibold text-red-800 dark:text-red-300">Failure details</h3>
            <p className="mt-1 text-sm text-red-700 dark:text-red-400">{execution.failureMessage}</p>
          </div>
        )}

        {hasUncertainTermination && (
          <div className="mt-4 p-3 rounded bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800">
            <h3 className="text-sm font-semibold text-amber-800 dark:text-amber-300">Termination uncertainty</h3>
            <p className="mt-1 text-sm text-amber-700 dark:text-amber-400">
              The execution termination status could not be confirmed. Do not treat this execution as definitively stopped.
            </p>
          </div>
        )}
      </div>

      {/* Execution details */}
      <div className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-5">
        <h2 className="text-lg font-bold mb-4">Execution details</h2>
        <div className="grid gap-3 sm:grid-cols-2 text-sm">
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Executor</span>
            <span className="text-zinc-900 dark:text-zinc-100">
              {execution.executorType} {execution.executorVersion}
            </span>
          </div>
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Duration</span>
            <span className="text-zinc-900 dark:text-zinc-100">{execution.durationSeconds}s</span>
          </div>
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Submitted</span>
            <span className="text-zinc-900 dark:text-zinc-100">
              {new Date(execution.submittedAt).toLocaleString()}
            </span>
          </div>
          {execution.startedAt && (
            <div className="flex flex-col">
              <span className="text-zinc-500 dark:text-zinc-500">Started</span>
              <span className="text-zinc-900 dark:text-zinc-100">
                {new Date(execution.startedAt).toLocaleString()}
              </span>
            </div>
          )}
          {execution.completedAt && (
            <div className="flex flex-col">
              <span className="text-zinc-500 dark:text-zinc-500">Completed</span>
              <span className="text-zinc-900 dark:text-zinc-100">
                {new Date(execution.completedAt).toLocaleString()}
              </span>
            </div>
          )}
          <div className="flex flex-col">
            <span className="text-zinc-500 dark:text-zinc-500">Attempt</span>
            <span className="text-zinc-900 dark:text-zinc-100">{execution.attemptNumber}</span>
          </div>
          {execution.workerId && (
            <div className="flex flex-col">
              <span className="text-zinc-500 dark:text-zinc-500">Worker</span>
              <span className="text-zinc-900 dark:text-zinc-100 font-mono text-xs">{execution.workerId}</span>
            </div>
          )}
        </div>
      </div>

      {/* Snapshot info */}
      {execution.snapshot && Object.keys(execution.snapshot).length > 0 && (
        <div className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-5">
          <h2 className="text-lg font-bold mb-4">Execution snapshot</h2>
          <pre className="text-xs font-mono text-zinc-600 dark:text-zinc-400 bg-zinc-50 dark:bg-zinc-800 p-3 rounded overflow-x-auto">
            {JSON.stringify(execution.snapshot, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}
