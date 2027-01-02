import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { TenantModule } from '../tenant/tenant.module';
import { QuotasService } from './quotas.service';
import { QuotasController } from './quotas.controller';

@Module({
  imports: [PrismaModule, TenantModule],
  providers: [QuotasService],
  exports: [QuotasService],
  controllers: [QuotasController],
})
export class QuotasModule {}