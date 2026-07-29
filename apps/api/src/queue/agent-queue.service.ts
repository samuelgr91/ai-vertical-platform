import {
  ConflictException,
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
import { InboundMessageProcessingService } from './inbound-message-processing.service';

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
    private readonly processing: InboundMessageProcessingService,
  ) {}

  onModuleInit(): void {
    this.queue = new Queue<InboundMessageJob>(queueName(this.config), {
      connection: queueConnection(this.config),
      defaultJobOptions: {
        attempts: this.processing.configuredMaxAttempts(),
        backoff: {
          type: 'exponential',
          delay: Number(
            this.config.get<string>('AGENT_JOB_BACKOFF_MS', '1000'),
          ),
          jitter: 0.2,
        },
        removeOnComplete: {
          age:
            Number(this.config.get<string>('AGENT_JOB_RETENTION_HOURS', '24')) *
            3600,
        },
        removeOnFail: {
          age:
            Number(
              this.config.get<string>(
                'AGENT_FAILED_JOB_RETENTION_HOURS',
                '168',
              ),
            ) * 3600,
        },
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
    let preparation: {
      shouldEnqueue: boolean;
      reprocessGeneration: number;
    };
    try {
      preparation = await this.processing.prepareForEnqueue(params);
    } catch {
      throw new ServiceUnavailableException({
        code: 'AGENT_QUEUE_STATE_UNAVAILABLE',
        message: 'Estado de processamento indisponível.',
      });
    }
    if (!preparation.shouldEnqueue) {
      return { jobId, seq: 0, queued: false };
    }

    let ticket: { seq: number; settled: boolean };
    try {
      ticket = await this.sequencer.takeTicket(
        params.tenantId,
        params.conversationId,
        params.messageId,
        preparation.reprocessGeneration,
      );
    } catch {
      throw new ServiceUnavailableException({
        code: 'AGENT_QUEUE_UNAVAILABLE',
        message: 'Fila de mensagens indisponível.',
      });
    }

    const payload: InboundMessageJob = {
      messageId: params.messageId,
      conversationId: params.conversationId,
      tenantId: params.tenantId,
      seq: ticket.seq,
      reprocessGeneration: preparation.reprocessGeneration,
    };

    // A duplicate jobId is a no-op in BullMQ: the redelivery cannot create a
    // second execution of the same message.
    try {
      await this.queue.add(INBOUND_MESSAGE_JOB, payload, { jobId });
    } catch {
      // Do not discard the ticket. A redelivery reuses the same sequence and
      // fills the original place instead of stranding every later message.
      await this.processing.markEnqueueFailed(params.messageId).catch(() => {
        // Preserve the enqueue error. Recovery also scans PENDING_ENQUEUE.
      });
      throw new ServiceUnavailableException({
        code: 'AGENT_QUEUE_UNAVAILABLE',
        message: 'Fila de mensagens indisponível.',
      });
    }
    try {
      await this.processing.markQueued(params.messageId);
    } catch {
      // Redis may already own the durable job. Returning 503 causes Meta to
      // redeliver, while the worker/recovery path safely converges by jobId.
      throw new ServiceUnavailableException({
        code: 'AGENT_QUEUE_STATE_UNAVAILABLE',
        message: 'Job enfileirado, mas estado ainda não foi confirmado.',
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

  async reprocessInboundMessage(params: {
    messageId: string;
    conversationId: string;
    tenantId: string;
    reason: string;
    reprocessedBy: string;
  }): Promise<{ jobId: string; seq: number; queued: boolean }> {
    if (!this.queue) {
      throw new ServiceUnavailableException('Fila de mensagens indisponível.');
    }
    await this.processing.assertManualReprocessAllowed(params);
    const jobId = inboundMessageJobId(params.messageId);
    const existing = await this.queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (['active', 'waiting', 'delayed', 'prioritized'].includes(state)) {
        throw new ConflictException({
          code: 'MESSAGE_ALREADY_QUEUED',
          message: 'A mensagem já possui processamento ativo.',
        });
      }
      await existing.remove();
    }
    await this.processing.resetForManualReprocess(params);
    return this.enqueueInboundMessage({
      messageId: params.messageId,
      conversationId: params.conversationId,
      tenantId: params.tenantId,
    });
  }
}
