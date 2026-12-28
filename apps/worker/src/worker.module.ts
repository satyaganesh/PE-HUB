import { Module } from '@nestjs/common';
import { PrismaService } from '../../api/src/prisma/prisma.service';
import { QueueService } from '../../api/src/execution/queue.service';
import { StorageService } from '../../api/src/storage/storage.service';
import { WorkerHealth } from './worker.health';
import { WorkerConfig, loadWorkerConfig } from './worker.config';
import { ExecutionPreparationService } from './execution/execution-preparation.service';
import { DockerK6Executor } from './execution/docker-k6-executor';
import { DockerNetworkEnforcement } from './execution/docker-network-enforcement';
import { DockerReconciliationService } from './execution/docker-reconciliation.service';
import { EXECUTOR } from './execution/executor.interface';
import { WorkerService } from './worker.service';

@Module({
  providers: [
    PrismaService,
    QueueService,
    StorageService,
    { provide: WorkerConfig, useFactory: loadWorkerConfig },
    ExecutionPreparationService,
    DockerNetworkEnforcement,
    DockerK6Executor,
    DockerReconciliationService,
    { provide: EXECUTOR, useExisting: DockerK6Executor },
    WorkerService,
    {
      provide: WorkerHealth,
      useFactory: (config: WorkerConfig) => new WorkerHealth(config.workerId),
      inject: [WorkerConfig],
    },
  ],
})
export class WorkerModule {}
