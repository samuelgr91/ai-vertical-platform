import {
  ConflictException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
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
import { MetricsService } from '../observability/metrics.service';
import { ObservabilityContextService } from '../observability/observability-context.service';
import { ObservabilityEventService } from '../observability/observability-event.service';
import { StructuredLoggerService } from '../observability/structured-logger.service';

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
    @Optional() private readonly context?: ObservabilityContextService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly events?: ObservabilityEventService,
    @Optional() private readonly structured?: StructuredLoggerService,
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
    this.context?.enrich({
      tenantId: params.tenantId,
      conversationId: params.conversationId,
      messageId: params.messageId,
      requestId: params.messageId,
    });
    if (!this.queue) {
      this.metrics?.observeQueue('failure', 'AGENT_QUEUE_UNAVAILABLE');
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
      this.metrics?.observeQueue('failure', 'AGENT_QUEUE_STATE_UNAVAILABLE');
      throw new ServiceUnavailableException({
        code: 'AGENT_QUEUE_STATE_UNAVAILABLE',
        message: 'Estado de processamento indisponível.',
      });
    }
    if (!preparation.shouldEnqueue) {
      this.metrics?.observeQueue('replay');
      await this.events?.record({
        tenantId: params.tenantId,
        conversationId: params.conversationId,
        messageId: params.messageId,
        requestId: params.messageId,
        eventCode: 'queue.enqueue.replayed',
        stage: 'queue',
        outcome: 'replay',
      });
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
      this.metrics?.observeQueue('failure', 'AGENT_QUEUE_UNAVAILABLE');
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
      this.metrics?.observeQueue('failure', 'AGENT_QUEUE_UNAVAILABLE');
      await this.events?.record({
        tenantId: params.tenantId,
        conversationId: params.conversationId,
        messageId: params.messageId,
        requestId: params.messageId,
        jobId,
        eventCode: 'queue.enqueue.failed',
        stage: 'queue',
        outcome: 'failure',
        errorCode: 'AGENT_QUEUE_UNAVAILABLE',
        attributes: { sequence: ticket.seq, queue: queueName(this.config) },
      });
      this.structured?.error(
        'queue.enqueue.failed',
        'queue',
        'AGENT_QUEUE_UNAVAILABLE',
        {
          tenantId: params.tenantId,
          conversationId: params.conversationId,
          messageId: params.messageId,
          requestId: params.messageId,
          jobId,
          attributes: { sequence: ticket.seq, queue: queueName(this.config) },
        },
      );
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
      this.metrics?.observeQueue('failure', 'AGENT_QUEUE_STATE_UNAVAILABLE');
      await this.events?.record({
        tenantId: params.tenantId,
        conversationId: params.conversationId,
        messageId: params.messageId,
        requestId: params.messageId,
        jobId,
        eventCode: 'queue.state_confirmation.failed',
        stage: 'queue',
        outcome: 'failure',
        errorCode: 'AGENT_QUEUE_STATE_UNAVAILABLE',
        attributes: { sequence: ticket.seq },
      });
      throw new ServiceUnavailableException({
        code: 'AGENT_QUEUE_STATE_UNAVAILABLE',
        message: 'Job enfileirado, mas estado ainda não foi confirmado.',
      });
    }

    this.logger.log(
      `Job ${jobId} enfileirado (conversa ${params.conversationId}, ordem ${ticket.seq})`,
    );
    this.context?.enrich({ jobId });
    this.metrics?.observeQueue('success');
    await this.events?.record({
      tenantId: params.tenantId,
      conversationId: params.conversationId,
      messageId: params.messageId,
      requestId: params.messageId,
      jobId,
      eventCode: 'queue.enqueue.completed',
      stage: 'queue',
      outcome: 'success',
      attributes: { sequence: ticket.seq, queue: queueName(this.config) },
    });
    this.structured?.info('queue.enqueue.completed', 'queue', 'success', {
      tenantId: params.tenantId,
      conversationId: params.conversationId,
      messageId: params.messageId,
      requestId: params.messageId,
      jobId,
      attributes: { sequence: ticket.seq, queue: queueName(this.config) },
    });
    return { jobId, seq: ticket.seq, queued: true };
  }

  async checkReadiness(): Promise<void> {
    if (!this.queue) throw new Error('queue unavailable');
    await this.queue.waitUntilReady();
    const counts = await this.queue.getJobCounts(
      'waiting',
      'active',
      'delayed',
      'failed',
    );
    for (const [state, count] of Object.entries(counts)) {
      this.metrics?.setQueueDepth(state, count);
    }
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
