import { Controller, Get, Post, Param, Body, UseGuards, Request, Query } from '@nestjs/common';
import { ProjectsService } from './projects.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('organizations/:orgId/projects')
@UseGuards(JwtAuthGuard)
export class ProjectsController {
  constructor(private svc: ProjectsService) {}
  @Get() list(@Request() req: any, @Param('orgId') orgId: string) { return this.svc.list(orgId, req.user.sub); }
  @Post() create(@Request() req: any, @Param('orgId') orgId: string, @Body() body: { name: string; description?: string }) {
    return this.svc.create(orgId, req.user.sub, body);
  }
  @Get(':projectId') get(@Request() req: any, @Param('orgId') orgId: string, @Param('projectId') projectId: string) {
    return this.svc.get(orgId, projectId, req.user.sub);
  }
}
