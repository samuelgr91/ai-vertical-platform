import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { MetricsService } from './metrics.service';
import { ObservabilityContextService } from './observability-context.service';
import { StructuredLoggerService } from './structured-logger.service';

function boundedRoute(request: Request): string {
  const route: unknown = request.route;
  const routePath =
    route &&
    typeof route === 'object' &&
    'path' in route &&
    typeof route.path === 'string'
      ? route.path
      : request.path;
  const value = `${request.baseUrl ?? ''}${routePath}`;
  return value
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi,
      ':id',
    )
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .slice(0, 160);
}

@Injectable()
export class ObservabilityHttpMiddleware implements NestMiddleware {
  constructor(
    private readonly context: ObservabilityContextService,
    private readonly metrics: MetricsService,
    private readonly logger: StructuredLoggerService,
  ) {}

  use(request: Request, response: Response, next: NextFunction): void {
    const context = this.context.createRoot('core-api', {
      correlationId: request.header('x-correlation-id'),
      requestId: request.header('x-request-id'),
      traceparent: request.header('traceparent'),
    });
    const started = performance.now();

    this.context.run(context, () => {
      response.setHeader('x-correlation-id', context.correlationId);
      response.setHeader('traceparent', this.context.traceparent());
      response.on('finish', () => {
        const durationMs = performance.now() - started;
        const route = boundedRoute(request);
        this.metrics.observeHttp(
          request.method,
          route,
          response.statusCode,
          durationMs,
        );
        this.logger.info(
          'http.request.completed',
          'http',
          response.statusCode < 500 ? 'success' : 'failure',
          {
            durationMs,
            errorCode:
              response.statusCode >= 500
                ? `HTTP_${response.statusCode}`
                : undefined,
            attributes: {
              method: request.method,
              route,
              statusCode: response.statusCode,
              statusClass: `${Math.floor(response.statusCode / 100)}xx`,
            },
          },
        );
      });
      next();
    });
  }
}
