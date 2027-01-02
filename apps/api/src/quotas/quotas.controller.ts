import { Controller, Get, Patch, Param, Body, UseGuards, Request } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { QuotasService } from './quotas.service';
import { UpdateQuotaDto } from './quota.dto';

@Controller('organizations')
@UseGuards(JwtAuthGuard)
export class QuotasController {
  constructor(private quotas: QuotasService) {}

  @Get(':id/quota')
  getQuota(@Request() req: any, @Param('id') id: string) {
    return this.quotas.getQuota(id, req.user.sub);
  }

  @Patch(':id/quota')
  updateQuota(@Request() req: any, @Param('id') id: string, @Body() body: UpdateQuotaDto) {
    return this.quotas.updateQuota(id, req.user.sub, body);
  }

  @Get(':id/usage')
  getUsage(@Request() req: any, @Param('id') id: string) {
    return this.quotas.getUsage(id, req.user.sub);
  }
}