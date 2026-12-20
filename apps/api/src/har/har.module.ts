import { Module } from '@nestjs/common';
import { HarService } from './har.service';
import { HarController } from './har.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { TenantModule } from '../tenant/tenant.module';

@Module({ imports: [PrismaModule, TenantModule], providers: [HarService], controllers: [HarController] })
export class HarModule {}
