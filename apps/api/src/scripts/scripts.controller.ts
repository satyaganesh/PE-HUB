import { Controller, Post, Body, UseGuards, Request } from '@nestjs/common';
import { ScriptsService } from './scripts.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('scripts')
@UseGuards(JwtAuthGuard)
export class ScriptsController {
  constructor(private svc: ScriptsService) {}
  @Post('generate') generate(@Body() body: { transactions: any[]; workload?: any }) {
    return { script: this.svc.generateK6(body.transactions, body.workload) };
  }
  @Post('save') save(@Request() req: any, @Body() body: { projectId: string; name: string; content: string }) {
    return this.svc.save(req.user.sub, body.projectId, body.name, body.content);
  }
}
