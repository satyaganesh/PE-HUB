import { apiJson, API_BASE, type ApiUser } from './auth';

export { apiJson, API_BASE, type ApiUser };

export interface Organization {
  id: string;
  name: string;
  slug: string;
  role: string;
  createdAt: string;
}

export interface Project {
  id: string;
  name: string;
  description?: string;
  organizationId: string;
  createdAt: string;
}

export interface Execution {
  id: string;
  organizationId: string;
  projectId: string;
  createdByUserId: string;
  scriptId: string;
  scriptVersion: number;
  scriptContentHash: string;
  workloadProfileId?: string;
  scenarioId?: string;
  executorType: string;
  executorVersion: string;
  status: 'CREATED' | 'VALIDATING' | 'QUEUED' | 'STARTING' | 'RUNNING' | 'STOPPING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT';
  durationSeconds: number;
  idempotencyKey?: string;
  requestHash: string;
  snapshot: Record<string, unknown>;
  snapshotHash: string;
  attemptNumber: number;
  version: number;
  failureCode?: string;
  failureMessage?: string;
  workerId?: string;
  claimedAt?: string;
  leaseExpiresAt?: string;
  lastHeartbeatAt?: string;
  maxRetries: number;
  submittedAt: string;
  startedAt?: string;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export async function listOrganizations(): Promise<Organization[]> {
  return apiJson<Organization[]>('/organizations');
}

export async function getOrganization(id: string): Promise<Organization> {
  return apiJson<Organization>(`/organizations/${id}`);
}

export async function createOrganization(name: string): Promise<Organization> {
  return apiJson<Organization>('/organizations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

export async function listProjects(orgId: string): Promise<Project[]> {
  return apiJson<Project[]>(`/organizations/${orgId}/projects`);
}

export async function createProject(orgId: string, name: string, description?: string): Promise<Project> {
  return apiJson<Project>(`/organizations/${orgId}/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, description }),
  });
}

export interface ExecutionListResponse {
  data: Execution[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export async function listExecutions(params?: {
  projectId?: string;
  status?: string[];
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}): Promise<ExecutionListResponse> {
  const searchParams = new URLSearchParams();
  if (params?.projectId) searchParams.set('projectId', params.projectId);
  if (params?.status) {
    for (const s of params.status) searchParams.append('status', s);
  }
  if (params?.page) searchParams.set('page', String(params.page));
  if (params?.limit) searchParams.set('limit', String(params.limit));
  if (params?.sortBy) searchParams.set('sortBy', params.sortBy);
  if (params?.sortOrder) searchParams.set('sortOrder', params.sortOrder);
  const query = searchParams.toString() ? `?${searchParams.toString()}` : '';
  return apiJson<ExecutionListResponse>(`/executions${query}`);
}

export async function getExecution(id: string): Promise<Execution> {
  return apiJson<Execution>(`/executions/${id}`);
}

export async function createExecution(body: {
  projectId: string;
  scriptId: string;
  durationSeconds: number;
  [key: string]: unknown;
}): Promise<Execution> {
  return apiJson<Execution>('/executions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function getArtifactUrl(executionId: string, artifactType: string): Promise<string> {
  return `${API_BASE}/executions/${executionId}/artifacts/${artifactType}`;
}

export interface OrganizationQuota {
  organizationId: string;
  monthlyExecutionLimit: number | null;
  storageLimitBytes: number | null;
  storageUsedBytes: number;
  retentionDays: number;
  createdAt: string;
  updatedAt: string;
}

export interface OrganizationUsage {
  organizationId: string;
  period: { start: string; end: string; timezone: string };
  executions: {
    used: number;
    limit: number | null;
    remaining: number | null;
    percentage: number | null;
  };
  storage: {
    usedBytes: number;
    limitBytes: number | null;
    remainingBytes: number | null;
    percentage: number | null;
  };
  retention: {
    retentionDays: number;
    lastRun: {
      id: string;
      startedAt: string;
      completedAt: string | null;
      status: string;
      deletedExecutions: number;
      deletedReports: number;
      deletedArtifacts: number;
      freedBytes: number;
      physicalDeletedArtifacts?: number;
      physicalDeletedBytes?: number;
      orphanArtifactsDeleted?: number;
    } | null;
  };
  estimatedCost: {
    currency: string;
    executionCostUsd: number;
    storageCostUsd: number;
    totalCostUsd: number;
    estimated: boolean;
    assumptions: string[];
  };
}

export async function getOrganizationQuota(organizationId: string): Promise<OrganizationQuota> {
  return apiJson<OrganizationQuota>(`/organizations/${organizationId}/quota`);
}

export async function updateOrganizationQuota(
  organizationId: string,
  data: { monthlyExecutionLimit?: number | null; storageLimitBytes?: number | null; retentionDays?: number },
): Promise<OrganizationQuota> {
  return apiJson<OrganizationQuota>(`/organizations/${organizationId}/quota`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

export async function getOrganizationUsage(organizationId: string): Promise<OrganizationUsage> {
  return apiJson<OrganizationUsage>(`/organizations/${organizationId}/usage`);
}
