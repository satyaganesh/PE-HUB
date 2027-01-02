import { IsInt, IsOptional, Min, ValidateIf } from 'class-validator';

export class UpdateQuotaDto {
  @IsOptional()
  @ValidateIf((o: UpdateQuotaDto) => o.monthlyExecutionLimit !== null && o.monthlyExecutionLimit !== undefined)
  @IsInt()
  @Min(0)
  monthlyExecutionLimit?: number | null;

  @IsOptional()
  @ValidateIf((o: UpdateQuotaDto) => o.storageLimitBytes !== null && o.storageLimitBytes !== undefined)
  @IsInt()
  @Min(0)
  storageLimitBytes?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  retentionDays?: number;
}