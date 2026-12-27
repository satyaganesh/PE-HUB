import { Module } from '@nestjs/common';
import { QueueService } from './queue.service';
import { PrismaModule } from '../prisma/prisma.module';
import { ObservabilityModule } from '../observability/observability.module';

@Module({ imports: [PrismaModule, ObservabilityModule], providers: [QueueService], exports: [QueueService] })
export class QueueModule {}
