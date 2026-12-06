import { Module } from '@nestjs/common';
import { TenantAuthorizationService } from './tenant-authorization.service';
import { PrismaModule } from '../prisma/prisma.module';

@Module({ imports: [PrismaModule], providers: [TenantAuthorizationService], exports: [TenantAuthorizationService] })
export class TenantModule {}
