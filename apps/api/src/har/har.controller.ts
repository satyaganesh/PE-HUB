import { Controller, Post, Get, Body, UseGuards, Request, Param } from '@nestjs/common';
import { HarService } from './har.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('har')
@UseGuards(JwtAuthGuard)
export class HarController {
  constructor(private svc: HarService) {}
  @Post('parse') parse(@Body() body: { orgId: string; projectId: string; har: any }) {
    return this.svc.parseAndStore(body.orgId, body.projectId, body.har);
  }
  @Post('uploads') create(@Body() body: { orgId: string; projectId: string }) {
    return this.svc.createUpload(body.orgId, body.projectId);
  }
}
