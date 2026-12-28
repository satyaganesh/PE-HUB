import { IsString, IsInt, IsOptional, IsUUID, IsArray, IsUrl, Min, MaxLength, IsIn } from 'class-validator';
import { ExecutionStatus } from '@prisma/client';

export const EXECUTION_STATUS_FILTERS = ['CREATED', 'VALIDATING', 'QUEUED', 'STARTING', 'RUNNING', 'STOPPING', 'COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'];

export class ExecutionListQueryDto {
  @IsOptional()
  @IsString()
  @IsUUID()
  projectId?: string;

  @IsOptional()
  @IsIn(EXECUTION_STATUS_FILTERS, { each: true, message: 'Invalid status filter' })
  status?: string[];

  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  limit?: number;

  @IsOptional()
  @IsString()
  sortBy?: string;

  @IsOptional()
  @IsString()
  sortOrder?: 'asc' | 'desc';
}

export class ExecutionListItemDto {
  id!: string;
  organizationId!: string;
  projectId!: string;
  createdByUserId!: string;
  scriptId!: string;
  scriptVersion!: number;
  scriptContentHash!: string;
  workloadProfileId?: string | null;
  scenarioId?: string | null;
  executorType!: string;
  executorVersion!: string;
  status!: string;
  durationSeconds!: number;
  idempotencyKey?: string | null;
  requestHash!: string;
  attemptNumber!: number;
  version!: number;
  failureCode?: string | null;
  failureMessage?: string | null;
  workerId?: string | null;
  claimedAt?: Date | string | null;
  leaseExpiresAt?: Date | string | null;
  lastHeartbeatAt?: Date | string | null;
  maxRetries!: number;
  submittedAt!: Date | string;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
  createdAt!: Date | string;
  updatedAt!: Date | string;
}

export class ExecutionListResponseDto {
  data!: ExecutionListItemDto[];
  meta!: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export class ExecutionCreateDto {
  @IsString()
  @IsUUID()
  projectId!: string;

  @IsString()
  @IsUUID()
  scriptId!: string;

  @IsString()
  @IsUUID()
  @IsOptional()
  workloadProfileId?: string;

  @IsString()
  @IsUUID()
  @IsOptional()
  scenarioId?: string;

  @IsString()
  @IsUUID()
  @IsOptional()
  targetEnvironmentId?: string;

  @IsInt()
  @Min(1)
  durationSeconds!: number;

  @IsString()
  @IsOptional()
  executorType?: string;

  @IsArray()
  @IsOptional()
  thresholds?: any[];

  @IsArray()
  @IsOptional()
  @IsUrl({}, { each: true })
  approvedDestinations?: string[];

  @IsString()
  @MaxLength(128)
  @IsOptional()
  idempotencyKey?: string;
}

export interface ExecutionCreateInput {
  projectId: string;
  scriptId: string;
  workloadProfileId?: string;
  scenarioId?: string;
  targetEnvironmentId?: string;
  durationSeconds: number;
  executorType?: string;
  thresholds?: any[];
  approvedDestinations?: string[];
  idempotencyKey?: string;
}
