import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
  ) {}

  async process(
    job: InboundMessageJob,
    execution: JobExecutionContext = {
      queueAttempt: 1,
      maxAttempts: 1,
      jobId: inboundMessageJobId(job.messageId),
    },
  ): Promise<void> {
    const authoritative = await this.loadAuthoritativeJob(job);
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
  ): Promise<{ role: string; content: string }[]> {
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
    return messages
      .reverse()
      .filter((message) => {
        if (message.senderType !== MessageSenderType.CONTACT) return true;
        const ticket = tickets.get(message.id);
        return ticket !== null && ticket !== undefined
          ? ticket < currentSeq
          : message.createdAt < currentCreatedAt;
      })
      .slice(-limit)
      .map((message) => ({
        role:
          message.senderType === MessageSenderType.CONTACT
            ? 'user'
            : 'assistant',
        content: message.content,
      }));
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
