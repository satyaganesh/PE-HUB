import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { ObservabilityService } from './observability.service';

const METRICS_PATH = '/metrics';

@Injectable()
export class HttpMetricsMiddleware implements NestMiddleware {
  constructor(private readonly observability: ObservabilityService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const method = req.method ?? 'UNKNOWN';
    const start = process.hrtime.bigint();

    res.on('finish', () => {
      // req.route is populated by Express routing after middleware runs,
      // so read it here to get the normalized route template.
      // For unmatched routes, use a fixed label to prevent unbounded
      // cardinality from raw paths containing IDs or query parameters.
      const routePath = (req as any).route?.path ?? 'unmatched';

      if (routePath === METRICS_PATH || routePath === '/metrics') {
        return;
      }

      const statusCode = String(res.statusCode ?? 0);
      const end = process.hrtime.bigint();
      const durationSeconds = Number(end - start) / 1_000_000_000;

      this.observability.observeHttpRequest(method, routePath, statusCode, durationSeconds);
    });

    next();
  }
}
