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
import { GoogleCalendarSyncService } from './google-calendar-sync.service';
import { GoogleCalendarWatchService } from './google-calendar-watch.service';
import { CalendarMutationService } from '../calendar/calendar-mutation.service';

@Injectable()
export class CalendarConsistencyScheduler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(CalendarConsistencyScheduler.name);
  private outboxTimer?: NodeJS.Timeout;
  private reconciliationTimer?: NodeJS.Timeout;
  private googleSyncTimer?: NodeJS.Timeout;
  private googleWatchTimer?: NodeJS.Timeout;
  private outboxRunning = false;
  private reconciliationRunning = false;
  private googleSyncRunning = false;
  private googleWatchRunning = false;
  private readonly activeTasks = new Set<Promise<void>>();
  private shuttingDown = false;

  constructor(
    private readonly outbox: CalendarOutboxProcessor,
    private readonly reconciliation: CalendarReconciliationService,
    private readonly googleSync: GoogleCalendarSyncService,
    private readonly googleWatch: GoogleCalendarWatchService,
    private readonly calendarMutations: CalendarMutationService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    this.outboxTimer = setInterval(
      () => this.launch(() => this.runOutbox()),
      this.positiveConfig('CALENDAR_OUTBOX_POLL_MS', 2_000),
    );
    this.reconciliationTimer = setInterval(
      () => this.launch(() => this.runReconciliation()),
      this.positiveConfig('CALENDAR_RECONCILIATION_INTERVAL_MS', 5 * 60_000),
    );
    this.googleSyncTimer = setInterval(
      () => this.launch(() => this.runGoogleSync()),
      this.positiveConfig('GOOGLE_CALENDAR_SYNC_POLL_MS', 1_000),
    );
    this.googleWatchTimer = setInterval(
      () => this.launch(() => this.runGoogleWatch()),
      this.positiveConfig('GOOGLE_CALENDAR_WATCH_POLL_MS', 60_000),
    );
    this.outboxTimer.unref();
    this.reconciliationTimer.unref();
    this.googleSyncTimer.unref();
    this.googleWatchTimer.unref();
    this.launch(() => this.runOutbox());
    this.launch(() => this.runGoogleSync());
    this.launch(() => this.runGoogleWatch());
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.outboxTimer) clearInterval(this.outboxTimer);
    if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
    if (this.googleSyncTimer) clearInterval(this.googleSyncTimer);
    if (this.googleWatchTimer) clearInterval(this.googleWatchTimer);
    await Promise.allSettled([...this.activeTasks]);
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

  async runGoogleSync(): Promise<void> {
    if (this.googleSyncRunning) return;
    this.googleSyncRunning = true;
    try {
      await this.googleSync.syncBatch();
      await this.calendarMutations.recoverPendingCompensations();
    } catch (error) {
      this.logger.warn(
        `Google sync pass deferred (${safeErrorSummary(error)})`,
      );
    } finally {
      this.googleSyncRunning = false;
    }
  }

  async runGoogleWatch(): Promise<void> {
    if (this.googleWatchRunning) return;
    this.googleWatchRunning = true;
    try {
      await this.googleWatch.renewDue();
    } catch (error) {
      this.logger.warn(
        `Google watch pass deferred (${safeErrorSummary(error)})`,
      );
    } finally {
      this.googleWatchRunning = false;
    }
  }

  private positiveConfig(name: string, fallback: number): number {
    const parsed = Number(this.config.get<string>(name, String(fallback)));
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
  }

  private launch(work: () => Promise<void>): void {
    if (this.shuttingDown) return;
    const task = work();
    this.activeTasks.add(task);
    void task.then(
      () => this.activeTasks.delete(task),
      () => this.activeTasks.delete(task),
    );
  }
}
