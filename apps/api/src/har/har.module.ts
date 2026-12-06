import { Module } from '@nestjs/common';
import { HarService } from './har.service';
import { HarController } from './har.controller';
import { PrismaModule } from '../prisma/prisma.module';

@Module({ imports: [PrismaModule], providers: [HarService], controllers: [HarController] })
export class HarModule {}
