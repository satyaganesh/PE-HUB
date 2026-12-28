import { Module } from '@nestjs/common';
import { QueueService } from './queue.service';
import { RecoveryScheduler } from './recovery.scheduler';
import { PrismaModule } from '../prisma/prisma.module';
import { ObservabilityModule } from '../observability/observability.module';

@Module({
  imports: [PrismaModule, ObservabilityModule],
  providers: [QueueService, RecoveryScheduler],
  exports: [QueueService, RecoveryScheduler],
})
export class QueueModule {}
