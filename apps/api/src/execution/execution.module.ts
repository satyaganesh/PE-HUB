import { Module } from '@nestjs/common';
import { ExecutionService } from './execution.service';
import { ExecutionController } from './execution.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { TenantModule } from '../tenant/tenant.module';
import { StorageModule } from '../storage/storage.module';

@Module({ imports: [PrismaModule, TenantModule, StorageModule], providers: [ExecutionService], controllers: [ExecutionController] })
export class ExecutionModule {}
