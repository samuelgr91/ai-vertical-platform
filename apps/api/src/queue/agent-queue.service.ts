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
  private queue: Queue | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly sequencer: ConversationSequencerService,
  ) {}

  onModuleInit(): void {
    this.queue = new Queue(queueName(this.config), {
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
  }): Promise<{ jobId: string; seq: number }> {
    if (!this.queue) {
      throw new ServiceUnavailableException('Fila de mensagens indisponível.');
    }

    // The ticket is taken while the HTTP request is still open, so the order
    // of tickets is the order deliveries were accepted.
    const seq = await this.sequencer.takeTicket(
      params.tenantId,
      params.conversationId,
    );

    const payload: InboundMessageJob = {
      messageId: params.messageId,
      conversationId: params.conversationId,
      tenantId: params.tenantId,
      seq,
    };

    const jobId = inboundMessageJobId(params.messageId);
    // A duplicate jobId is a no-op in BullMQ: the redelivery cannot create a
    // second execution of the same message.
    await this.queue.add(INBOUND_MESSAGE_JOB, payload, { jobId });

    this.logger.log(
      `Job ${jobId} enfileirado (conversa ${params.conversationId}, ordem ${seq})`,
    );
    return { jobId, seq };
  }

  /** Exposed for tests/diagnostics — never used to bypass the queue. */
  getQueue(): Queue {
    if (!this.queue) throw new Error('Fila não inicializada.');
    return this.queue;
  }
}
