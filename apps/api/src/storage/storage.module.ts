import { Module } from '@nestjs/common';
import { StorageService } from './storage.service';
import { PrismaModule } from '../prisma/prisma.module';

import { QuotasModule } from '../quotas/quotas.module';
@Module({ imports: [PrismaModule, QuotasModule], providers: [StorageService], exports: [StorageService] })
export class StorageModule {}
