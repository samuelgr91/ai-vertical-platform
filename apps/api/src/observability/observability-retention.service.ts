import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ObservabilityEventService } from './observability-event.service';
import { StructuredLoggerService } from './structured-logger.service';

@Injectable()
export class ObservabilityRetentionService
  implements OnModuleInit, OnModuleDestroy
{
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly events: ObservabilityEventService,
    private readonly logger: StructuredLoggerService,
  ) {}

  onModuleInit(): void {
    const intervalMs = Number(
      this.config.get<string>('OBSERVABILITY_RETENTION_INTERVAL_MS', '3600000'),
    );
    this.timer = setInterval(() => void this.prune(), intervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async prune(): Promise<number> {
    const days = Number(
      this.config.get<string>('OBSERVABILITY_EVENT_RETENTION_DAYS', '30'),
    );
    try {
      const count = await this.events.pruneOlderThan(days);
      if (count > 0) {
        this.logger.info(
          'observability.retention.completed',
          'retention',
          'success',
          { attributes: { deletedCount: count } },
        );
      }
      return count;
    } catch {
      this.logger.error(
        'observability.retention.failed',
        'retention',
        'OBSERVABILITY_RETENTION_FAILED',
      );
      return 0;
    }
  }
}
