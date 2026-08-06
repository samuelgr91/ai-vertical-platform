import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { safeErrorSummary } from '../common/security/safe-error';
import { EventRescheduleService } from './event-reschedule.service';

/** Runs only in the standalone worker process, never in HTTP API replicas. */
@Injectable()
export class EventRescheduleExpirationScheduler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(EventRescheduleExpirationScheduler.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private activeTask?: Promise<number>;
  private shuttingDown = false;

  constructor(
    private readonly reschedules: EventRescheduleService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(
      () => this.launch(),
      this.positiveConfig('RESCHEDULE_EXPIRATION_POLL_MS', 2_000),
    );
    this.timer.unref();
    this.launch();
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.timer) clearInterval(this.timer);
    if (this.activeTask) await this.activeTask;
  }

  async runOnce(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      return await this.reschedules.expireDue(
        this.positiveConfig('RESCHEDULE_EXPIRATION_BATCH_SIZE', 50),
      );
    } catch (error: unknown) {
      this.logger.warn(
        `Reschedule expiry pass deferred (${safeErrorSummary(error)})`,
      );
      return 0;
    } finally {
      this.running = false;
    }
  }

  private positiveConfig(name: string, fallback: number): number {
    const value = Number(this.config.get<string>(name, String(fallback)));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }

  private launch(): void {
    if (this.shuttingDown || this.activeTask) return;
    const task = this.runOnce();
    this.activeTask = task;
    void task.then(
      () => {
        if (this.activeTask === task) this.activeTask = undefined;
      },
      () => {
        if (this.activeTask === task) this.activeTask = undefined;
      },
    );
  }
}
