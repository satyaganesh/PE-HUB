import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { validateSecurityConfig } from './config/security-config.validator';

async function bootstrap() {
  // Validate security configuration before starting
  const validation = validateSecurityConfig(process.env);
  if (!validation.valid) {
    console.error('Security configuration validation failed:');
    for (const err of validation.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const app = await NestFactory.create(AppModule);
  app.use(helmet());
  app.enableCors({ origin: process.env.CORS_ORIGIN?.split(',') ?? ['http://localhost:3000'], credentials: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  const config = new DocumentBuilder().setTitle('PE Hub API').setVersion('0.1.0').addBearerAuth().build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document);
  await app.listen(process.env.PORT ? Number(process.env.PORT) : 3001);

  // Enable NestJS shutdown hooks so providers implementing
  // OnApplicationShutdown (e.g. RecoveryScheduler) are invoked on termination.
  // NestJS registers SIGTERM/SIGINT listeners that call app.close() exactly once.
  app.enableShutdownHooks();
}
bootstrap();
