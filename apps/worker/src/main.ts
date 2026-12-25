import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';
import { WorkerService } from './worker.service';

async function bootstrap(): Promise<void> {
  // createApplicationContext does not start an HTTP server: the worker exposes
  // no public API. Health/readiness is reported through structured logs and the
  // in-process WorkerHealth state.
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const workerService = app.get(WorkerService);

  const shutdown = async (): Promise<void> => {
    try {
      await workerService.stop();
    } finally {
      await app.close();
    }
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  await workerService.start();
}

bootstrap().catch((err) => {
  console.error('Worker failed to start', err);
  process.exit(1);
});
