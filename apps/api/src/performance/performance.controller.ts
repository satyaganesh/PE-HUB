import { Controller, Get, Post, Param, Body, UseGuards, Request } from '@nestjs/common';
import { PerformanceService } from './performance.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('projects/:projectId/performance')
@UseGuards(JwtAuthGuard)
export class PerformanceController {
  constructor(private svc: PerformanceService) {}
  @Post('requirements') createReq(@Request() req: any, @Param('projectId') pid: string, @Body() body: any) { return this.svc.createRequirement(pid, req.user.sub, body); }
  @Get('requirements') listReq(@Request() req: any, @Param('projectId') pid: string) { return this.svc.listRequirements(pid, req.user.sub); }
  @Post('workloads') createWl(@Request() req: any, @Param('projectId') pid: string, @Body() body: any) { return this.svc.createWorkload(pid, req.user.sub, body); }
  @Get('workloads') listWl(@Request() req: any, @Param('projectId') pid: string) { return this.svc.listWorkloads(pid, req.user.sub); }
  @Post('scenarios') createSc(@Request() req: any, @Param('projectId') pid: string, @Body() body: any) { return this.svc.createScenario(pid, req.user.sub, body); }
  @Get('scenarios') listSc(@Request() req: any, @Param('projectId') pid: string) { return this.svc.listScenarios(pid, req.user.sub); }
  @Post('strategies') createSt(@Request() req: any, @Param('projectId') pid: string, @Body() body: any) { return this.svc.createStrategy(pid, req.user.sub, body); }
  @Get('strategies') listSt(@Request() req: any, @Param('projectId') pid: string) { return this.svc.listStrategies(pid, req.user.sub); }
}
