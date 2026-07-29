import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AgentQueueService } from './agent-queue.service';
import { inboundMessageJobId } from './agent-queue.constants';
import { ConversationSequencerService } from './conversation-sequencer.service';
import { InboundMessageProcessingService } from './inbound-message-processing.service';

/**
 * Reconciles PostgreSQL processing rows with BullMQ.
 *
 * Queue.add uses the stable Message-based jobId, so recovering a row whose
 * Redis job still exists is a no-op. Missing jobs are recreated; exhausted
 * failed jobs are terminally recorded and unblock the next conversation turn.
 */
@Injectable()
export class AgentJobRecoveryService implements OnModuleDestroy {
  private readonly logger = new Logger(AgentJobRecoveryService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly config: ConfigService,
    private readonly queue: AgentQueueService,
    private readonly processing: InboundMessageProcessingService,
    private readonly sequencer: ConversationSequencerService,
  ) {}

  async start(): Promise<void> {
    await this.recoverOnce();
    const intervalMs = positiveNumber(
      this.config.get<string>('AGENT_RECOVERY_INTERVAL_MS', '30000'),
      30_000,
    );
    this.timer = setInterval(() => {
      void this.recoverOnce().catch(() => {
        this.logger.warn('Falha ao reconciliar jobs pendentes');
      });
    }, intervalMs);
    this.timer.unref();
  }

  async recoverOnce(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let recovered = 0;
    try {
      const staleMs = positiveNumber(
        this.config.get<string>('AGENT_PROCESSING_STALE_MS', '120000'),
        120_000,
      );
      const rows = await this.processing.listRecoverable(
        new Date(Date.now() - staleMs),
      );
      for (const row of rows) {
        const job = await this.queue
          .getQueue()
          .getJob(inboundMessageJobId(row.id));
        if (job) {
          const state = await job.getState();
          if (state === 'failed') {
            await this.processing.finalizeOrphanedAttempt({
              messageId: row.id,
              conversationId: row.conversationId,
            });
            const [seq] = await this.sequencer.getTickets(
              row.conversation.tenantId,
              row.conversationId,
              [row.id],
            );
            if (seq !== null) {
              await this.sequencer.complete(
                row.conversation.tenantId,
                row.conversationId,
                seq,
              );
            }
          }
          continue;
        }
        await this.queue.enqueueInboundMessage({
          messageId: row.id,
          conversationId: row.conversationId,
          tenantId: row.conversation.tenantId,
        });
        recovered += 1;
      }
      if (recovered > 0) {
        this.logger.log(`${recovered} job(s) órfão(s) reenfileirado(s)`);
      }
      return recovered;
    } finally {
      this.running = false;
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
