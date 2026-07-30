import { Global, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { MetricsService } from './metrics.service';
import { MetricsController } from './metrics.controller';
import { ObservabilityContextService } from './observability-context.service';
import { ObservabilityEventService } from './observability-event.service';
import { ObservabilityHttpMiddleware } from './observability-http.middleware';
import { ObservabilityRetentionService } from './observability-retention.service';
import { StructuredLoggerService } from './structured-logger.service';

@Global()
@Module({
  imports: [PrismaModule],
  controllers: [MetricsController],
  providers: [
    ObservabilityContextService,
    StructuredLoggerService,
    MetricsService,
    ObservabilityEventService,
    ObservabilityRetentionService,
    ObservabilityHttpMiddleware,
  ],
  exports: [
    ObservabilityContextService,
    StructuredLoggerService,
    MetricsService,
    ObservabilityEventService,
  ],
})
export class ObservabilityModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(ObservabilityHttpMiddleware).forRoutes('*');
  }
}
