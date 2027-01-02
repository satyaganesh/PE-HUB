'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ProtectedRoute } from '@/components/ProtectedRoute';
import { getOrganization, type Organization } from '@/lib/api';
import { getOrganizationUsage, type OrganizationUsage } from '@/lib/api';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function percent(value: number | null): string {
  return value === null ? 'Unlimited' : `${value.toFixed(1)}%`;
}

function usageBar(percentage: number | null): string {
  if (percentage === null) return 'h-2 w-full rounded-full bg-zinc-300 dark:bg-zinc-700';
  const width = Math.min(100, Math.max(0, percentage));
  return `h-2 w-full rounded-full ${width >= 90 ? 'bg-red-500' : width >= 75 ? 'bg-amber-500' : 'bg-black dark:bg-white'}`;
}

export default function OrganizationUsagePage() {
  return (
    <ProtectedRoute>
      <OrganizationUsageContent />
    </ProtectedRoute>
  );
}

function OrganizationUsageContent() {
  const params = useParams();
  const orgId = params?.orgId as string;
  const [org, setOrg] = useState<Organization | null>(null);
  const [usage, setUsage] = useState<OrganizationUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    Promise.all([getOrganization(orgId), getOrganizationUsage(orgId)])
      .then(([organization, usageData]) => {
        if (!mounted) return;
        setOrg(organization);
        setUsage(usageData);
      })
      .catch((err: Error) => {
        if (mounted) setError(err.message || 'Failed to load usage');
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [orgId]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black dark:border-white"></div>
        <p className="mt-4 text-zinc-600 dark:text-zinc-400">Loading usage...</p>
      </div>
    );
  }

  if (error || !org || !usage) {
    return (
      <div className="flex flex-col items-center justify-center h-64 text-red-500">
        <p>{error || 'Usage information is not available'}</p>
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
          <h1 className="text-2xl font-bold">Usage &amp; quotas</h1>
          <p className="text-zinc-600 dark:text-zinc-400">
            {org.name} &bull; monthly accounting period UTC
          </p>
        </div>
        <Link
          href={`/organizations/${orgId}`}
          className="px-4 py-2 rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-sm self-start sm:self-center"
        >
          Back to organization
        </Link>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <section className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-6">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold">Executions</h2>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                {usage.executions.used} of {usage.executions.limit ?? 'unlimited'} this month
              </p>
            </div>
            <span className="text-2xl font-bold">{usage.executions.remaining ?? '∞'}</span>
          </div>
          <div className={usageBar(usage.executions.percentage)} />
          <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
            {percent(usage.executions.percentage)} used &bull; remaining {usage.executions.remaining ?? 'unlimited'}
          </p>
        </section>

        <section className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-6">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold">Storage</h2>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                {formatBytes(usage.storage.usedBytes)} of {usage.storage.limitBytes === null ? 'unlimited' : formatBytes(usage.storage.limitBytes)}
              </p>
            </div>
            <span className="text-2xl font-bold">{usage.storage.remainingBytes === null ? '∞' : formatBytes(usage.storage.remainingBytes)}</span>
          </div>
          <div className={usageBar(usage.storage.percentage)} />
          <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
            {percent(usage.storage.percentage)} used &bull; remaining {usage.storage.remainingBytes === null ? 'unlimited' : formatBytes(usage.storage.remainingBytes)}
          </p>
        </section>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <section className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-6">
          <h2 className="text-lg font-bold">Retention</h2>
          <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
            Expired terminal executions and reports are retained for {usage.retention.retentionDays} days.
          </p>
          <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
            Last cleanup: {usage.retention.lastRun ? `${new Date(usage.retention.lastRun.startedAt).toLocaleString()} (${usage.retention.lastRun.status})` : 'No cleanup run recorded'}
          </p>
          {usage.retention.lastRun && (
            <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
              Removed {usage.retention.lastRun.deletedExecutions} executions, {usage.retention.lastRun.deletedReports} reports, and{' '}
              {usage.retention.lastRun.deletedArtifacts} artifacts ({formatBytes(usage.retention.lastRun.freedBytes)}).
            </p>
          )}
        </section>

        <section className="rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-6">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-bold">Estimated cost</h2>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">Planning estimate only, not an actual invoice</p>
            </div>
            <span className="rounded bg-amber-100 px-2 py-1 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
              ESTIMATED
            </span>
          </div>
          <p className="mt-3 text-2xl font-bold">${usage.estimatedCost.totalCostUsd.toFixed(4)}</p>
          <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
            Executions ${usage.estimatedCost.executionCostUsd.toFixed(4)} + storage ${usage.estimatedCost.storageCostUsd.toFixed(4)}
          </p>
          <ul className="mt-3 space-y-1 text-xs text-zinc-600 dark:text-zinc-400">
            {usage.estimatedCost.assumptions.map((assumption) => (
              <li key={assumption}>{assumption}</li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}