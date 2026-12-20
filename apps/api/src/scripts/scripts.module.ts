import { Module } from '@nestjs/common';
import { ScriptsService } from './scripts.service';
import { ScriptsController } from './scripts.controller';
import { PrismaModule } from '../prisma/prisma.module';
import { TenantModule } from '../tenant/tenant.module';

@Module({ imports: [PrismaModule, TenantModule], providers: [ScriptsService], controllers: [ScriptsController] })
export class ScriptsModule {}
