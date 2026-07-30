import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { safeErrorSummary } from '../common/security/safe-error';
import { CalendarOutboxProcessor } from './calendar-outbox.processor';
import { CalendarReconciliationService } from './calendar-reconciliation.service';

@Injectable()
export class CalendarConsistencyScheduler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(CalendarConsistencyScheduler.name);
  private outboxTimer?: NodeJS.Timeout;
  private reconciliationTimer?: NodeJS.Timeout;
  private outboxRunning = false;
  private reconciliationRunning = false;

  constructor(
    private readonly outbox: CalendarOutboxProcessor,
    private readonly reconciliation: CalendarReconciliationService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    this.outboxTimer = setInterval(
      () => void this.runOutbox(),
      this.positiveConfig('CALENDAR_OUTBOX_POLL_MS', 2_000),
    );
    this.reconciliationTimer = setInterval(
      () => void this.runReconciliation(),
      this.positiveConfig('CALENDAR_RECONCILIATION_INTERVAL_MS', 5 * 60_000),
    );
    this.outboxTimer.unref();
    this.reconciliationTimer.unref();
    void this.runOutbox();
  }

  onModuleDestroy(): void {
    if (this.outboxTimer) clearInterval(this.outboxTimer);
    if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
  }

  async runOutbox(): Promise<void> {
    if (this.outboxRunning) return;
    this.outboxRunning = true;
    try {
      await this.outbox.drainOnce();
    } catch (error) {
      this.logger.warn(
        `Calendar outbox pass deferred (${safeErrorSummary(error)})`,
      );
    } finally {
      this.outboxRunning = false;
    }
  }

  async runReconciliation(): Promise<void> {
    if (this.reconciliationRunning) return;
    this.reconciliationRunning = true;
    try {
      await this.reconciliation.reconcileBatch();
    } catch (error) {
      this.logger.warn(
        `Calendar reconciliation pass deferred (${safeErrorSummary(error)})`,
      );
    } finally {
      this.reconciliationRunning = false;
    }
  }

  private positiveConfig(name: string, fallback: number): number {
    const parsed = Number(this.config.get<string>(name, String(fallback)));
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
  }
}
