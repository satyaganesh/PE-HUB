import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { StorageModule } from '../storage/storage.module';
import { QuotasModule } from '../quotas/quotas.module';
import { RetentionService } from './retention.service';
import { RetentionScheduler } from './retention.scheduler';

@Module({
  imports: [PrismaModule, StorageModule, QuotasModule],
  providers: [RetentionService, RetentionScheduler],
  exports: [RetentionService, RetentionScheduler],
})
export class RetentionModule {}