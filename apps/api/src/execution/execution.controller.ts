import { Controller, Post, Get, Body, Param, UseGuards, Request, Res } from '@nestjs/common';
import { ExecutionService } from './execution.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ExecutionCreateDto } from './execution.dto';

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
