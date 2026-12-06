import { Module } from '@nestjs/common';
import { PerformanceService } from './performance.service';
import { PerformanceController } from './performance.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { TenantModule } from '../tenant/tenant.module';

@Module({ imports: [PrismaModule, TenantModule], providers: [PerformanceService], controllers: [PerformanceController] })
export class PerformanceModule {}
