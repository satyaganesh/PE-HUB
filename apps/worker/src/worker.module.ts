import { Module } from '@nestjs/common';
import { PrismaService } from '../../api/src/prisma/prisma.service';
import { QueueService } from '../../api/src/execution/queue.service';
import { WorkerHealth } from './worker.health';
import { WorkerConfig, loadWorkerConfig } from './worker.config';
import { ExecutionPreparationService } from './execution/execution-preparation.service';
import { WorkerService } from './worker.service';

@Module({
  providers: [
    PrismaService,
    QueueService,
    { provide: WorkerConfig, useFactory: loadWorkerConfig },
    ExecutionPreparationService,
    WorkerService,
    {
      provide: WorkerHealth,
      useFactory: (config: WorkerConfig) => new WorkerHealth(config.workerId),
      inject: [WorkerConfig],
    },
  ],
})
export class WorkerModule {}
