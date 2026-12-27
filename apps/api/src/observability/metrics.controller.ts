import { Controller, Get, UseGuards, Res, Headers } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ObservabilityService } from './observability.service';
import { Response } from 'express';

@Controller('metrics')
export class MetricsController {
  constructor(private readonly observability: ObservabilityService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  async getMetrics(@Res() res: Response) {
    const contentType = this.observability.getContentType();
    const body = await this.observability.getMetrics();
    res.set('Content-Type', contentType);
    res.send(body);
  }
}
