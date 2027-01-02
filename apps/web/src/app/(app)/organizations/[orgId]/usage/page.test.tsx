import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import UsagePage from '@/app/(app)/organizations/[orgId]/usage/page';

const mockParams = { orgId: 'org-1' };

vi.mock('next/navigation', () => ({
  useParams: () => mockParams,
}));

vi.mock('@/components/ProtectedRoute', () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const mockGetOrganization = vi.fn();
const mockGetOrganizationUsage = vi.fn();

vi.mock('@/lib/api', () => ({
  getOrganization: (...args: unknown[]) => mockGetOrganization(...args),
  getOrganizationUsage: (...args: unknown[]) => mockGetOrganizationUsage(...args),
}));

describe('Organization usage page', () => {
  it('renders monthly usage, storage, retention, and estimated cost', async () => {
    mockGetOrganization.mockResolvedValue({
      id: 'org-1',
      name: 'Acme Load Testing',
      slug: 'acme',
      role: 'OWNER',
      createdAt: '2026-01-01T00:00:00Z',
    });
    mockGetOrganizationUsage.mockResolvedValue({
      organizationId: 'org-1',
      period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z', timezone: 'UTC' },
      executions: { used: 4, limit: 10, remaining: 6, percentage: 40 },
      storage: {
        usedBytes: 1_500_000,
        limitBytes: 5_000_000,
        remainingBytes: 3_500_000,
        percentage: 30,
      },
      retention: {
        retentionDays: 30,
        lastRun: {
          id: 'run-1',
          startedAt: '2026-01-15T00:00:00Z',
          completedAt: '2026-01-15T00:01:00Z',
          status: 'COMPLETED',
          deletedExecutions: 2,
          deletedReports: 1,
          deletedArtifacts: 3,
          freedBytes: 2000,
        },
      },
      estimatedCost: {
        currency: 'USD',
        executionCostUsd: 0.004,
        storageCostUsd: 0.0345,
        totalCostUsd: 0.0385,
        estimated: true,
        assumptions: ['Execution cost assumes USD 0.001 per execution run.'],
      },
    });

    render(<UsagePage />);

    await waitFor(() => expect(screen.getByText(/Acme Load Testing/)).toBeInTheDocument());
    expect(screen.getByText(/4\s+of\s+10\s+this month/)).toBeInTheDocument();
    expect(screen.getByText(/40\.0% used/)).toBeInTheDocument();
    expect(screen.getByText(/ESTIMATED/)).toBeInTheDocument();
    expect(screen.getByText(/0\.0385/)).toBeInTheDocument();
    expect(screen.getByText(/30\s+days/)).toBeInTheDocument();
    expect(screen.getByText(/2\s+executions,\s+1\s+reports,\s+and\s+3\s+artifacts/)).toBeInTheDocument();
  });

  it('shows an error when usage cannot be loaded', async () => {
    mockGetOrganization.mockRejectedValue(new Error('Forbidden'));
    mockGetOrganizationUsage.mockRejectedValue(new Error('Forbidden'));

    render(<UsagePage />);

    await waitFor(() => expect(screen.getByText('Forbidden')).toBeInTheDocument());
  });
});