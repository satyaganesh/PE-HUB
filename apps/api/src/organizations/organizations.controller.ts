import { Controller, Get, Post, Patch, Delete, Param, Body, UseGuards, Request } from '@nestjs/common';
import { OrganizationsService } from './organizations.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('organizations')
@UseGuards(JwtAuthGuard)
export class OrganizationsController {
  constructor(private orgs: OrganizationsService) {}
  @Get() list(@Request() req: any) { return this.orgs.listForUser(req.user.sub); }
  @Post() create(@Request() req: any, @Body() body: { name: string }) { return this.orgs.create(req.user.sub, body.name); }
  @Get(':id') get(@Request() req: any, @Param('id') id: string) { return this.orgs.get(id, req.user.sub); }
  @Patch(':id') update(@Request() req: any, @Param('id') id: string, @Body() body: { name?: string }) { return this.orgs.update(id, req.user.sub, body); }
  @Get(':id/members') members(@Request() req: any, @Param('id') id: string) { return this.orgs.listMembers(id, req.user.sub); }
  @Patch(':id/members/:userId') updateRole(@Request() req: any, @Param('id') id: string, @Param('userId') userId: string, @Body() body: { role: string }) {
    return this.orgs.updateMemberRole(id, req.user.sub, userId, body.role);
  }
  @Delete(':id/members/:userId') remove(@Request() req: any, @Param('id') id: string, @Param('userId') userId: string) {
    return this.orgs.removeMember(id, req.user.sub, userId);
  }
}
