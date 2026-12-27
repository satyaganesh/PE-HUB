import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ObservabilityService } from './observability.service';
import { MetricsController } from './metrics.controller';

@Module({
  imports: [PrismaModule],
  providers: [ObservabilityService],
  controllers: [MetricsController],
  exports: [ObservabilityService],
})
export class ObservabilityModule {}
