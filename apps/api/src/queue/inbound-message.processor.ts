import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type AgentHistoryMessage,
  buildAgentHistory,
} from '../conversations/agent-history';
import { ConversationAgentRunnerService } from '../conversations/conversation-agent-runner.service';
import { MessageSenderType } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppInboundAudioService } from '../whatsapp/whatsapp-inbound-audio.service';
import type { TenantMeta } from '../tenants/tenants.service';
import { AgentJobError, normalizeAgentJobError } from './agent-job.errors';
import {
  InboundMessageJob,
  inboundMessageJobId,
} from './agent-queue.constants';
import { ConversationSequencerService } from './conversation-sequencer.service';
import { InboundMessageProcessingService } from './inbound-message-processing.service';
import { OutboundDeliveryService } from './outbound-delivery.service';
import { MetricsService } from '../observability/metrics.service';
import { ObservabilityContextService } from '../observability/observability-context.service';
import { ObservabilityEventService } from '../observability/observability-event.service';
import { StructuredLoggerService } from '../observability/structured-logger.service';

export interface JobExecutionContext {
  queueAttempt: number;
  maxAttempts: number;
  jobId: string;
}

/**
 * Executes one durable inbound-message attempt.
 *
 * The processor reuses a response already linked to the inbound Message and
 * delegates each outbound chunk to its PostgreSQL delivery ledger. It only
 * advances the FIFO cursor after success or a terminal failure; a transient
 * failure keeps later messages behind this one while BullMQ retries it.
 */
@Injectable()
export class InboundMessageProcessor {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runner: ConversationAgentRunnerService,
    private readonly sequencer: ConversationSequencerService,
    private readonly processing: InboundMessageProcessingService,
    private readonly outbound: OutboundDeliveryService,
    private readonly inboundAudio: WhatsAppInboundAudioService,
    private readonly config: ConfigService,
    @Optional() private readonly observability?: ObservabilityContextService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly events?: ObservabilityEventService,
    @Optional() private readonly structured?: StructuredLoggerService,
  ) {}

  async process(
    job: InboundMessageJob,
    execution: JobExecutionContext = {
      queueAttempt: 1,
      maxAttempts: 1,
      jobId: inboundMessageJobId(job.messageId),
    },
  ): Promise<void> {
    const started = performance.now();
    const authoritative = await this.loadAuthoritativeJob(job);
    this.observability?.enrich({
      correlationId: authoritative.correlationId ?? undefined,
      traceId: authoritative.traceId ?? undefined,
      requestId: authoritative.message.id,
      messageId: authoritative.message.id,
      conversationId: authoritative.conversationId,
      jobId: execution.jobId,
      tenantId: authoritative.tenantId,
      vertical: authoritative.vertical,
    });
    await this.events?.record({
      tenantId: authoritative.tenantId,
      conversationId: authoritative.conversationId,
      messageId: authoritative.message.id,
      requestId: authoritative.message.id,
      jobId: execution.jobId,
      correlationId: authoritative.correlationId ?? undefined,
      traceId: authoritative.traceId ?? undefined,
      vertical: authoritative.vertical,
      eventCode: 'worker.attempt.started',
      stage: 'worker',
      outcome: 'started',
      attributes: {
        queueAttempt: execution.queueAttempt,
        maxAttempts: execution.maxAttempts,
        sequence: job.seq,
      },
    });
    await this.assertOfficialSequence(authoritative, job.seq);

    const attempt = await this.processing.beginAttempt({
      messageId: authoritative.message.id,
      queueAttempt: execution.queueAttempt,
      maxAttempts: execution.maxAttempts,
      jobId: execution.jobId,
    });
    if (attempt.alreadyCompleted) {
      await this.sequencer.complete(
        authoritative.tenantId,
        authoritative.conversationId,
        job.seq,
      );
      this.metrics?.observeJob(
        'replay',
        authoritative.vertical,
        performance.now() - started,
      );
      await this.events?.record({
        tenantId: authoritative.tenantId,
        conversationId: authoritative.conversationId,
        messageId: authoritative.message.id,
        requestId: authoritative.message.id,
        jobId: execution.jobId,
        vertical: authoritative.vertical,
        eventCode: 'worker.attempt.replayed',
        stage: 'worker',
        outcome: 'replay',
        durationMs: performance.now() - started,
        attributes: { queueAttempt: execution.queueAttempt },
      });
      return;
    }

    let terminal = false;
    try {
      const executionConfig = this.requireExecutionConfig(authoritative);
      const ordered = await this.sequencer.waitForTurn(
        authoritative.tenantId,
        authoritative.conversationId,
        job.seq,
        {
          timeoutMs: Number(
            this.config.get<string>('AGENT_ORDER_WAIT_MS', '60000'),
          ),
        },
      );
      if (!ordered) {
        throw new AgentJobError('ORDER_WAIT_TIMEOUT', true);
      }

      let response = attempt.response;
      if (!response) {
        const messageContent = await this.resolveMessageContent({
          id: authoritative.message.id,
          content: authoritative.message.content,
          metadata: authoritative.message.metadata,
          tenantId: authoritative.tenantId,
          contactId: authoritative.contactId,
          vertical: executionConfig.vertical,
          apiToken: executionConfig.whatsapp.apiToken,
        });
        const history = await this.buildHistory(
          authoritative.tenantId,
          authoritative.conversationId,
          authoritative.message.id,
          authoritative.message.createdAt,
          job.seq,
        );
        const outcome = await this.runner.run({
          tenantId: authoritative.tenantId,
          conversationId: authoritative.conversationId,
          contactId: authoritative.contactId,
          vertical: executionConfig.vertical,
          message: messageContent,
          history,
          requestId: authoritative.message.id,
        });
        if (outcome.status === 'lock_unavailable') {
          throw new AgentJobError('LOCK_UNAVAILABLE', true);
        }
        if (outcome.status === 'lock_lost') {
          throw new AgentJobError('LOCK_LOST', false);
        }
        if (!outcome.reply?.reply) {
          throw new AgentJobError('AGENT_UNAVAILABLE', true);
        }
        response = await this.processing.persistResponse({
          inboundMessageId: authoritative.message.id,
          conversationId: authoritative.conversationId,
          content: outcome.reply.reply,
          needsHandoff: outcome.reply.needsHandoff,
          handoffReason: outcome.reply.handoffReason,
          safetyDecision: outcome.reply.safetyDecision ?? null,
        });
      }

      await this.outbound.deliverWhatsApp({
        messageId: response.id,
        phoneNumberId: executionConfig.whatsapp.phoneNumberId,
        apiToken: executionConfig.whatsapp.apiToken,
        recipient: executionConfig.recipient,
        content: response.content,
      });
      const completed = await this.processing.completeAttempt({
        messageId: authoritative.message.id,
        attemptId: attempt.id,
      });
      if (!completed) {
        throw new AgentJobError('ATTEMPT_SUPERSEDED', true);
      }
      this.metrics?.observeJob(
        'success',
        authoritative.vertical,
        performance.now() - started,
      );
      await this.events?.record({
        tenantId: authoritative.tenantId,
        conversationId: authoritative.conversationId,
        messageId: authoritative.message.id,
        requestId: authoritative.message.id,
        jobId: execution.jobId,
        vertical: authoritative.vertical,
        eventCode: 'worker.attempt.completed',
        stage: 'worker',
        outcome: response ? 'success' : 'failure',
        durationMs: performance.now() - started,
        attributes: { queueAttempt: execution.queueAttempt },
      });
      this.structured?.info('worker.attempt.completed', 'worker', 'success', {
        durationMs: performance.now() - started,
        vertical: authoritative.vertical,
        attributes: { queueAttempt: execution.queueAttempt },
      });
      terminal = true;
    } catch (error: unknown) {
      const failure = normalizeAgentJobError(error);
      if (failure.code === 'ATTEMPT_SUPERSEDED') {
        terminal = false;
        throw failure;
      }
      terminal =
        !failure.retryable || execution.queueAttempt >= execution.maxAttempts;
      await this.processing.failAttempt({
        messageId: authoritative.message.id,
        conversationId: authoritative.conversationId,
        attemptId: attempt.id,
        error: failure,
        final: terminal,
        handoffReason:
          failure.code === 'LOCK_LOST'
            ? 'conversation_lock_lost'
            : failure.code === 'WHATSAPP_AMBIGUOUS'
              ? 'whatsapp_delivery_ambiguous'
              : undefined,
      });
      const attemptOutcome = terminal ? 'failure' : 'retry';
      this.metrics?.observeJob(
        attemptOutcome,
        authoritative.vertical,
        performance.now() - started,
        failure.code,
      );
      if (!terminal) {
        this.metrics?.observeRetry(failure.code, authoritative.vertical);
      }
      await this.events?.record({
        tenantId: authoritative.tenantId,
        conversationId: authoritative.conversationId,
        messageId: authoritative.message.id,
        requestId: authoritative.message.id,
        jobId: execution.jobId,
        vertical: authoritative.vertical,
        eventCode: terminal
          ? 'worker.attempt.failed'
          : 'worker.attempt.retry_scheduled',
        stage: 'worker',
        outcome: attemptOutcome,
        errorCode: failure.code,
        durationMs: performance.now() - started,
        attributes: {
          queueAttempt: execution.queueAttempt,
          maxAttempts: execution.maxAttempts,
          retryable: failure.retryable,
        },
      });
      this.structured?.warn(
        terminal ? 'worker.attempt.failed' : 'worker.attempt.retry_scheduled',
        'worker',
        attemptOutcome,
        {
          errorCode: failure.code,
          durationMs: performance.now() - started,
          vertical: authoritative.vertical,
          attributes: {
            queueAttempt: execution.queueAttempt,
            maxAttempts: execution.maxAttempts,
            retryable: failure.retryable,
          },
        },
      );
      throw failure;
    } finally {
      if (terminal) {
        await this.sequencer.complete(
          authoritative.tenantId,
          authoritative.conversationId,
          job.seq,
        );
      }
    }
  }

  async finalizeQueueFailure(
    job: InboundMessageJob,
    code: 'JOB_STALLED' | 'PROCESSING_INFRASTRUCTURE' = 'JOB_STALLED',
  ): Promise<void> {
    const authoritative = await this.loadAuthoritativeJob(job);
    await this.assertOfficialSequence(authoritative, job.seq);
    await this.processing.finalizeOrphanedAttempt({
      messageId: authoritative.message.id,
      conversationId: authoritative.conversationId,
      code,
    });
    await this.sequencer.complete(
      authoritative.tenantId,
      authoritative.conversationId,
      job.seq,
    );
  }

  private async loadAuthoritativeJob(job: InboundMessageJob): Promise<{
    message: {
      id: string;
      content: string;
      metadata: unknown;
      createdAt: Date;
    };
    conversationId: string;
    tenantId: string;
    contactId: string;
    vertical: string;
    correlationId: string | null;
    traceId: string | null;
    recipient: string | null;
    whatsapp:
      | {
          enabled?: boolean;
          phoneNumberId?: string;
          apiToken?: string;
        }
      | undefined;
  }> {
    const message = await this.prisma.message.findUnique({
      where: { id: job.messageId },
      select: {
        id: true,
        content: true,
        metadata: true,
        createdAt: true,
        conversationId: true,
        senderType: true,
        processingReprocessCount: true,
        correlationId: true,
        traceId: true,
      },
    });
    if (!message) throw new AgentJobError('MESSAGE_NOT_FOUND', false);
    if (message.senderType !== MessageSenderType.CONTACT) {
      throw new AgentJobError('UNSUPPORTED_MESSAGE', false);
    }
    if (message.processingReprocessCount !== (job.reprocessGeneration ?? 0)) {
      throw new AgentJobError('INVALID_JOB', false);
    }
    if (message.conversationId !== job.conversationId) {
      throw new AgentJobError('INVALID_JOB', false);
    }

    const conversation = await this.prisma.conversation.findUnique({
      where: { id: message.conversationId },
      select: {
        id: true,
        tenantId: true,
        contactId: true,
        contact: { select: { id: true, phone: true } },
        tenant: { select: { vertical: true, metadata: true } },
      },
    });
    if (
      !conversation ||
      conversation.tenantId !== job.tenantId ||
      !conversation.contactId ||
      !conversation.contact
    ) {
      throw new AgentJobError('INVALID_JOB', false);
    }
    const waConfig = ((conversation.tenant.metadata ?? {}) as TenantMeta)
      .whatsappConfig;
    return {
      message: {
        id: message.id,
        content: message.content,
        metadata: message.metadata,
        createdAt: message.createdAt,
      },
      conversationId: conversation.id,
      tenantId: conversation.tenantId,
      contactId: conversation.contactId,
      vertical: conversation.tenant.vertical,
      correlationId: message.correlationId,
      traceId: message.traceId,
      recipient: conversation.contact.phone,
      whatsapp: waConfig,
    };
  }

  private async assertOfficialSequence(
    authoritative: {
      tenantId: string;
      conversationId: string;
      message: { id: string };
    },
    claimedSequence: number,
  ): Promise<void> {
    const [officialSequence] = await this.sequencer.getTickets(
      authoritative.tenantId,
      authoritative.conversationId,
      [authoritative.message.id],
    );
    if (officialSequence !== claimedSequence) {
      throw new AgentJobError('INVALID_JOB', false);
    }
  }

  private requireExecutionConfig(authoritative: {
    vertical: string;
    recipient: string | null;
    whatsapp:
      | {
          enabled?: boolean;
          phoneNumberId?: string;
          apiToken?: string;
        }
      | undefined;
  }): {
    vertical: 'HEALTHCARE' | 'EDUCATION';
    recipient: string;
    whatsapp: { phoneNumberId: string; apiToken: string };
  } {
    if (
      authoritative.vertical !== 'HEALTHCARE' &&
      authoritative.vertical !== 'EDUCATION'
    ) {
      throw new AgentJobError('UNSUPPORTED_VERTICAL', false);
    }
    if (
      !authoritative.whatsapp?.enabled ||
      !authoritative.whatsapp.phoneNumberId ||
      !authoritative.whatsapp.apiToken ||
      !authoritative.recipient
    ) {
      throw new AgentJobError('WHATSAPP_CONFIG_MISSING', false);
    }
    return {
      vertical: authoritative.vertical,
      recipient: authoritative.recipient,
      whatsapp: {
        phoneNumberId: authoritative.whatsapp.phoneNumberId,
        apiToken: authoritative.whatsapp.apiToken,
      },
    };
  }

  /** Prior turns, excluding the message being processed. */
  private async buildHistory(
    tenantId: string,
    conversationId: string,
    currentMessageId: string,
    currentCreatedAt: Date,
    currentSeq: number,
    limit = 10,
  ): Promise<AgentHistoryMessage[]> {
    const messages = await this.prisma.message.findMany({
      where: {
        conversationId,
        id: { not: currentMessageId },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit * 3,
      select: {
        id: true,
        senderType: true,
        content: true,
        createdAt: true,
      },
    });
    const contactMessages = messages.filter(
      (message) => message.senderType === MessageSenderType.CONTACT,
    );
    const ticketValues = await this.sequencer.getTickets(
      tenantId,
      conversationId,
      contactMessages.map((message) => message.id),
    );
    const tickets = new Map(
      contactMessages.map((message, index) => [
        message.id,
        ticketValues[index],
      ]),
    );
    const priorMessages = messages.reverse().filter((message) => {
      if (message.senderType !== MessageSenderType.CONTACT) return true;
      const ticket = tickets.get(message.id);
      return ticket !== null && ticket !== undefined
        ? ticket < currentSeq
        : message.createdAt < currentCreatedAt;
    });
    return buildAgentHistory(priorMessages, limit);
  }

  private async resolveMessageContent(params: {
    id: string;
    content: string;
    metadata: unknown;
    tenantId: string;
    contactId: string;
    vertical: string;
    apiToken: string;
  }): Promise<string> {
    const metadata =
      params.metadata &&
      typeof params.metadata === 'object' &&
      !Array.isArray(params.metadata)
        ? (params.metadata as Record<string, unknown>)
        : {};
    if (
      metadata.messageType !== 'audio' ||
      metadata.transcriptionPending !== true
    ) {
      return params.content;
    }
    const mediaId =
      typeof metadata.mediaId === 'string' ? metadata.mediaId : null;
    if (!mediaId) {
      throw new AgentJobError('UNSUPPORTED_MESSAGE', false);
    }
    const transcribed = await this.inboundAudio.transcribe({
      mediaId,
      apiToken: params.apiToken,
      tenantId: params.tenantId,
      contactId: params.contactId,
      analyzeAccent: params.vertical === 'EDUCATION',
    });
    const content =
      transcribed ?? '[Áudio recebido — não foi possível transcrever]';
    await this.prisma.message.update({
      where: { id: params.id },
      data: {
        content,
        metadata: {
          ...metadata,
          transcriptionPending: false,
        },
      },
    });
    return content;
  }
}
