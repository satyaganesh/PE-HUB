import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { ObservabilityModule } from './observability/observability.module';
import { HttpMetricsMiddleware } from './observability/http-metrics.middleware';
import { OrganizationsModule } from './organizations/organizations.module';
import { ProjectsModule } from './projects/projects.module';
import { StorageModule } from './storage/storage.module';
import { PerformanceModule } from './performance/performance.module';
import { HarModule } from './har/har.module';
import { ScriptsModule } from './scripts/scripts.module';
import { ExecutionModule } from './execution/execution.module';
import { QueueModule } from './execution/queue.module';
import { QuotasModule } from './quotas/quotas.module';
import { RetentionModule } from './retention/retention.module';
import { TenantModule } from './tenant/tenant.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    HealthModule,
    AuthModule,
    ObservabilityModule,
    OrganizationsModule,
    ProjectsModule,
    StorageModule,
    PerformanceModule,
    HarModule,
    ScriptsModule,
    ExecutionModule,
    QueueModule,
    QuotasModule,
    RetentionModule,
    TenantModule,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(HttpMetricsMiddleware).forRoutes('*');
  }
}
