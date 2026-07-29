import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import {
  INBOUND_MESSAGE_JOB,
  InboundMessageJob,
  inboundMessageJobId,
  queueConnection,
  queueName,
} from './agent-queue.constants';
import { ConversationSequencerService } from './conversation-sequencer.service';

/**
 * Point 4 — the producer side. Lives in the HTTP process only; the consumer
 * runs in a separate worker process so the two can be scaled and restarted
 * independently.
 */
@Injectable()
export class AgentQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentQueueService.name);
  private queue: Queue<InboundMessageJob> | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly sequencer: ConversationSequencerService,
  ) {}

  onModuleInit(): void {
    this.queue = new Queue<InboundMessageJob>(queueName(this.config), {
      connection: queueConnection(this.config),
      defaultJobOptions: {
        // Keep finished jobs briefly for inspection, then let Redis reclaim
        // the memory. Retry policy itself belongs to Point 5.
        removeOnComplete: {
          age:
            Number(this.config.get<string>('AGENT_JOB_RETENTION_HOURS', '24')) *
            3600,
        },
        removeOnFail: false,
      },
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue?.close();
    this.queue = null;
  }

  /**
   * Hand the heavy work to the worker.
   *
   * Throws when Redis will not confirm the job: the caller must NOT report
   * success to Meta in that case, because nothing would ever process the
   * message. The already-persisted Message stays, so a redelivery of the same
   * externalId can enqueue it again under the same jobId.
   */
  async enqueueInboundMessage(params: {
    messageId: string;
    conversationId: string;
    tenantId: string;
  }): Promise<{ jobId: string; seq: number; queued: boolean }> {
    if (!this.queue) {
      throw new ServiceUnavailableException('Fila de mensagens indisponível.');
    }

    const jobId = inboundMessageJobId(params.messageId);
    let ticket: { seq: number; settled: boolean };
    try {
      ticket = await this.sequencer.takeTicket(
        params.tenantId,
        params.conversationId,
        params.messageId,
      );
    } catch {
      throw new ServiceUnavailableException({
        code: 'AGENT_QUEUE_UNAVAILABLE',
        message: 'Fila de mensagens indisponível.',
      });
    }

    // The stable ticket survives longer than BullMQ's completed-job
    // retention. If its cursor already passed, this logical message was
    // settled and a late webhook redelivery must not execute it again.
    if (ticket.settled) {
      return { jobId, seq: ticket.seq, queued: false };
    }

    const payload: InboundMessageJob = {
      messageId: params.messageId,
      conversationId: params.conversationId,
      tenantId: params.tenantId,
      seq: ticket.seq,
    };

    // A duplicate jobId is a no-op in BullMQ: the redelivery cannot create a
    // second execution of the same message.
    try {
      await this.queue.add(INBOUND_MESSAGE_JOB, payload, { jobId });
    } catch {
      // Do not discard the ticket. A redelivery reuses the same sequence and
      // fills the original place instead of stranding every later message.
      throw new ServiceUnavailableException({
        code: 'AGENT_QUEUE_UNAVAILABLE',
        message: 'Fila de mensagens indisponível.',
      });
    }

    this.logger.log(
      `Job ${jobId} enfileirado (conversa ${params.conversationId}, ordem ${ticket.seq})`,
    );
    return { jobId, seq: ticket.seq, queued: true };
  }

  /** Exposed for tests/diagnostics — never used to bypass the queue. */
  getQueue(): Queue<InboundMessageJob> {
    if (!this.queue) throw new Error('Fila não inicializada.');
    return this.queue;
  }
}
