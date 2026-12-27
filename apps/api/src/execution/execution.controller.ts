import { Controller, Post, Get, Body, Param, UseGuards, Request, Res, Query, BadRequestException } from '@nestjs/common';
import { Response } from 'express';
import { ExecutionService } from './execution.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ExecutionCreateDto, ExecutionListQueryDto, ExecutionListResponseDto } from './execution.dto';

const EXECUTION_STATUS_FILTERS = ['CREATED', 'VALIDATING', 'QUEUED', 'STARTING', 'RUNNING', 'STOPPING', 'COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'];

@Controller('executions')
@UseGuards(JwtAuthGuard)
export class ExecutionController {
  constructor(private svc: ExecutionService) {}

  @Post()
  async create(
    @Request() req: any,
    @Body() body: ExecutionCreateDto,
    @Res({ passthrough: true }) res: any,
  ) {
    const { execution, isDuplicate } = await this.svc.createExecution(req.user.sub, body);
    if (isDuplicate) {
      res.status(200).set('X-Duplicate', 'true');
    }
    return execution;
  }

  @Get()
  async list(
    @Request() req: any,
    @Query() query: ExecutionListQueryDto,
  ): Promise<ExecutionListResponseDto> {
    // Normalize query params: page/limit come as strings from URL query
    const page = query.page ? Number(query.page) : 1;
    const limit = query.limit ? Number(query.limit) : 20;

    if (!Number.isInteger(page) || page < 1) throw new BadRequestException('Invalid page');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('Invalid limit');

    // Normalize status: can be a single string or array of strings
    let statusFilter: string[] | undefined;
    if (query.status) {
      const statuses = Array.isArray(query.status) ? query.status : [query.status];
      for (const s of statuses) {
        if (!EXECUTION_STATUS_FILTERS.includes(s)) {
          throw new BadRequestException(`Invalid status filter: ${s}`);
        }
      }
      statusFilter = statuses;
    }

    return this.svc.listExecutions(req.user.sub, {
      projectId: query.projectId,
      status: statusFilter,
      page,
      limit,
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
    });
  }

  @Get(':id')
  async get(@Request() req: any, @Param('id') id: string) {
    return this.svc.getExecution(req.user.sub, id);
  }

  @Get(':id/artifacts/:artifactType')
  async getArtifact(
    @Request() req: any,
    @Param('id') id: string,
    @Param('artifactType') artifactType: string,
    @Res() res: any,
  ) {
    const artifact = await this.svc.getArtifact(req.user.sub, id, artifactType);
    res.set('Content-Type', artifact.contentType);
    res.set('Content-Length', String(artifact.size));
    res.set('X-Artifact-Checksum', artifact.checksum);
    res.send(artifact.buffer);
  }
}
