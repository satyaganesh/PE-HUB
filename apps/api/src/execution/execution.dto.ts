import { IsString, IsInt, IsOptional, IsUUID, IsArray, IsUrl, Min, MaxLength } from 'class-validator';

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
  @IsUrl({}, { each: true })
  @IsOptional()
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
