import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { MedicalSafetyDecision } from '../ai-service/ai-service.service';
import { Prisma } from '../generated/prisma/client';
import {
  MessageProcessingAttemptStatus,
  MessageProcessingStatus,
  MessageSenderType,
  OutboundDeliveryStatus,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { AgentJobError, AGENT_JOB_ERROR_MESSAGES } from './agent-job.errors';

export interface ProcessingAttempt {
  id: string;
  number: number;
  alreadyCompleted: boolean;
  response: { id: string; content: string } | null;
}

interface FailureInput {
  messageId: string;
  conversationId: string;
  attemptId: string | null;
  error: AgentJobError;
  final: boolean;
  handoffReason?: string;
}

@Injectable()
export class InboundMessageProcessingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  configuredMaxAttempts(): number {
    const parsed = Number(
      this.config.get<string>('AGENT_JOB_MAX_ATTEMPTS', '3'),
    );
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 3;
  }

  initialProcessingData(): {
    processingStatus: MessageProcessingStatus;
    processingMaxAttempts: number;
  } {
    return {
      processingStatus: MessageProcessingStatus.PENDING_ENQUEUE,
      processingMaxAttempts: this.configuredMaxAttempts(),
    };
  }

  async prepareForEnqueue(params: {
    messageId: string;
    conversationId: string;
    tenantId: string;
  }): Promise<{
    shouldEnqueue: boolean;
    reprocessGeneration: number;
  }> {
    const message = await this.prisma.message.findFirst({
      where: {
        id: params.messageId,
        conversationId: params.conversationId,
        conversation: { tenantId: params.tenantId },
        senderType: MessageSenderType.CONTACT,
      },
      select: {
        processingStatus: true,
        processingReprocessCount: true,
      },
    });
    if (!message) {
      throw new AgentJobError('INVALID_JOB', false);
    }
    if (
      message.processingStatus === MessageProcessingStatus.COMPLETED ||
      message.processingStatus === MessageProcessingStatus.FAILED
    ) {
      return {
        shouldEnqueue: false,
        reprocessGeneration: message.processingReprocessCount,
      };
    }
    if (!message.processingStatus) {
      await this.prisma.message.update({
        where: { id: params.messageId },
        data: this.initialProcessingData(),
      });
    }
    return {
      shouldEnqueue: true,
      reprocessGeneration: message.processingReprocessCount,
    };
  }

  async markQueued(messageId: string): Promise<void> {
    await this.prisma.message.updateMany({
      where: {
        id: messageId,
        processingStatus: {
          in: [
            MessageProcessingStatus.PENDING_ENQUEUE,
            MessageProcessingStatus.ENQUEUE_FAILED,
            MessageProcessingStatus.QUEUED,
          ],
        },
      },
      data: {
        processingStatus: MessageProcessingStatus.QUEUED,
        processingLastErrorCode: null,
        processingLastErrorMessage: null,
      },
    });
  }

  async markEnqueueFailed(messageId: string): Promise<void> {
    await this.prisma.message.updateMany({
      where: {
        id: messageId,
        processingStatus: {
          in: [
            MessageProcessingStatus.PENDING_ENQUEUE,
            MessageProcessingStatus.ENQUEUE_FAILED,
          ],
        },
      },
      data: {
        processingStatus: MessageProcessingStatus.ENQUEUE_FAILED,
        processingLastErrorCode: 'PROCESSING_INFRASTRUCTURE',
        processingLastErrorMessage:
          AGENT_JOB_ERROR_MESSAGES.PROCESSING_INFRASTRUCTURE,
      },
    });
  }

  async beginAttempt(params: {
    messageId: string;
    queueAttempt: number;
    jobId: string;
    maxAttempts: number;
  }): Promise<ProcessingAttempt> {
    return this.prisma.$transaction(async (tx) => {
      const message = await tx.message.findUnique({
        where: { id: params.messageId },
        select: {
          processingStatus: true,
          processingAttemptCount: true,
          reply: { select: { id: true, content: true } },
        },
      });
      if (!message) throw new AgentJobError('MESSAGE_NOT_FOUND', false);
      if (message.processingStatus === MessageProcessingStatus.COMPLETED) {
        return {
          id: '',
          number: message.processingAttemptCount,
          alreadyCompleted: true,
          response: message.reply,
        };
      }
      if (message.processingStatus === MessageProcessingStatus.FAILED) {
        throw new AgentJobError('ALREADY_FINAL', false);
      }

      const now = new Date();
      await tx.messageProcessingAttempt.updateMany({
        where: {
          messageId: params.messageId,
          status: MessageProcessingAttemptStatus.STARTED,
        },
        data: {
          status: MessageProcessingAttemptStatus.ABANDONED,
          errorCode: 'JOB_STALLED',
          errorMessage: AGENT_JOB_ERROR_MESSAGES.JOB_STALLED,
          finishedAt: now,
        },
      });

      const updated = await tx.message.update({
        where: { id: params.messageId },
        data: {
          processingStatus: MessageProcessingStatus.PROCESSING,
          processingAttemptCount: { increment: 1 },
          processingMaxAttempts: params.maxAttempts,
          processingLastErrorCode: null,
          processingLastErrorMessage: null,
          processingStartedAt: now,
          processingFailedAt: null,
        },
        select: { processingAttemptCount: true },
      });
      const attempt = await tx.messageProcessingAttempt.create({
        data: {
          messageId: params.messageId,
          attemptNumber: updated.processingAttemptCount,
          queueAttempt: params.queueAttempt,
          jobId: params.jobId,
        },
        select: { id: true },
      });
      return {
        id: attempt.id,
        number: updated.processingAttemptCount,
        alreadyCompleted: false,
        response: message.reply,
      };
    });
  }

  async persistResponse(params: {
    inboundMessageId: string;
    conversationId: string;
    content: string;
    needsHandoff: boolean;
    handoffReason: string | null;
    safetyDecision?: MedicalSafetyDecision | null;
  }): Promise<{ id: string; content: string }> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const inbound = await tx.message.findUnique({
          where: { id: params.inboundMessageId },
          select: {
            reply: { select: { id: true, content: true } },
            correlationId: true,
            traceId: true,
          },
        });
        if (!inbound) throw new AgentJobError('MESSAGE_NOT_FOUND', false);
        if (inbound.reply) return inbound.reply;

        const response = await tx.message.create({
          data: {
            conversationId: params.conversationId,
            senderType: MessageSenderType.AGENT,
            content: params.content,
            inReplyToId: params.inboundMessageId,
            correlationId: inbound.correlationId,
            traceId: inbound.traceId,
            ...(params.safetyDecision
              ? { metadata: { safetyDecision: params.safetyDecision } }
              : {}),
          },
          select: { id: true, content: true },
        });
        if (params.needsHandoff) {
          await this.setStickyHandoff(
            tx,
            params.conversationId,
            params.handoffReason,
          );
        }
        return response;
      });
    } catch (error: unknown) {
      if ((error as { code?: string })?.code === 'P2002') {
        const replay = await this.prisma.message.findUnique({
          where: { inReplyToId: params.inboundMessageId },
          select: { id: true, content: true },
        });
        if (replay) return replay;
      }
      if (error instanceof AgentJobError) throw error;
      throw new AgentJobError('RESPONSE_PERSISTENCE_FAILED', true);
    }
  }

  async completeAttempt(params: {
    messageId: string;
    attemptId: string;
  }): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const attempt = await tx.messageProcessingAttempt.updateMany({
        where: {
          id: params.attemptId,
          messageId: params.messageId,
          status: MessageProcessingAttemptStatus.STARTED,
        },
        data: {
          status: MessageProcessingAttemptStatus.SUCCEEDED,
          finishedAt: new Date(),
        },
      });
      if (attempt.count === 0) return false;

      const message = await tx.message.updateMany({
        where: {
          id: params.messageId,
          processingStatus: MessageProcessingStatus.PROCESSING,
        },
        data: {
          processingStatus: MessageProcessingStatus.COMPLETED,
          processingLastErrorCode: null,
          processingLastErrorMessage: null,
          processingCompletedAt: new Date(),
          processingFailedAt: null,
        },
      });
      if (message.count !== 1) {
        throw new AgentJobError('PROCESSING_INFRASTRUCTURE', true);
      }
      return true;
    });
  }

  async failAttempt(input: FailureInput): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      if (input.attemptId) {
        await tx.messageProcessingAttempt.updateMany({
          where: {
            id: input.attemptId,
            status: MessageProcessingAttemptStatus.STARTED,
          },
          data: {
            status: input.final
              ? MessageProcessingAttemptStatus.FAILED
              : MessageProcessingAttemptStatus.RETRY_SCHEDULED,
            errorCode: input.error.code,
            errorMessage: input.error.message,
            finishedAt: now,
          },
        });
      } else if (input.final) {
        await tx.messageProcessingAttempt.updateMany({
          where: {
            messageId: input.messageId,
            status: MessageProcessingAttemptStatus.STARTED,
          },
          data: {
            status: MessageProcessingAttemptStatus.ABANDONED,
            errorCode: input.error.code,
            errorMessage: input.error.message,
            finishedAt: now,
          },
        });
      }

      await tx.message.updateMany({
        where: {
          id: input.messageId,
          processingStatus: { not: MessageProcessingStatus.COMPLETED },
        },
        data: {
          processingStatus: input.final
            ? MessageProcessingStatus.FAILED
            : MessageProcessingStatus.RETRY_SCHEDULED,
          processingLastErrorCode: input.error.code,
          processingLastErrorMessage: input.error.message,
          ...(input.final ? { processingFailedAt: now } : {}),
        },
      });

      if (!input.final) return false;

      const fallback = await tx.message.updateMany({
        where: {
          id: input.messageId,
          processingStatus: MessageProcessingStatus.FAILED,
          processingFallbackAt: null,
        },
        data: { processingFallbackAt: now },
      });
      if (fallback.count === 0) return false;

      await this.setStickyHandoff(
        tx,
        input.conversationId,
        input.handoffReason ?? 'agent_processing_failed',
      );
      return true;
    });
  }

  async finalizeOrphanedAttempt(params: {
    messageId: string;
    conversationId: string;
    code?: 'JOB_STALLED' | 'PROCESSING_INFRASTRUCTURE';
  }): Promise<void> {
    const error = new AgentJobError(params.code ?? 'JOB_STALLED', false);
    await this.failAttempt({
      messageId: params.messageId,
      conversationId: params.conversationId,
      attemptId: null,
      error,
      final: true,
    });
  }

  async listRecoverable(staleBefore: Date, limit = 100) {
    return this.prisma.message.findMany({
      where: {
        senderType: MessageSenderType.CONTACT,
        externalId: { not: null },
        OR: [
          {
            processingStatus: {
              in: [
                MessageProcessingStatus.PENDING_ENQUEUE,
                MessageProcessingStatus.ENQUEUE_FAILED,
                MessageProcessingStatus.QUEUED,
                MessageProcessingStatus.RETRY_SCHEDULED,
              ],
            },
          },
          {
            processingStatus: MessageProcessingStatus.PROCESSING,
            processingStartedAt: { lt: staleBefore },
          },
        ],
      },
      select: {
        id: true,
        conversationId: true,
        conversation: { select: { tenantId: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
  }

  async resetForManualReprocess(params: {
    tenantId: string;
    conversationId: string;
    messageId: string;
    reason: string;
    reprocessedBy: string;
  }): Promise<number> {
    const message = await this.prisma.message.findFirst({
      where: {
        id: params.messageId,
        conversationId: params.conversationId,
        conversation: { tenantId: params.tenantId },
        senderType: MessageSenderType.CONTACT,
      },
      select: {
        processingStatus: true,
        reply: {
          select: {
            id: true,
            outboundDeliveries: {
              select: { status: true },
            },
          },
        },
      },
    });
    if (!message) throw new NotFoundException('Mensagem não encontrada');
    this.validateManualCandidate(message);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.message.update({
        where: { id: params.messageId },
        data: {
          processingStatus: MessageProcessingStatus.PENDING_ENQUEUE,
          processingMaxAttempts: this.configuredMaxAttempts(),
          processingLastErrorCode: null,
          processingLastErrorMessage: null,
          processingStartedAt: null,
          processingCompletedAt: null,
          processingFailedAt: null,
          processingReprocessCount: { increment: 1 },
          processingLastReprocessReason: params.reason,
          processingLastReprocessedBy: params.reprocessedBy,
          processingLastReprocessedAt: new Date(),
        },
        select: { processingReprocessCount: true },
      });
      if (message.reply) {
        await tx.outboundMessageDelivery.updateMany({
          where: {
            messageId: message.reply.id,
            status: OutboundDeliveryStatus.FAILED,
          },
          data: {
            status: OutboundDeliveryStatus.RETRY_SCHEDULED,
            lastErrorCode: null,
            lastErrorMessage: null,
          },
        });
      }
      return updated.processingReprocessCount;
    });
  }

  async assertManualReprocessAllowed(params: {
    tenantId: string;
    conversationId: string;
    messageId: string;
  }): Promise<void> {
    const message = await this.prisma.message.findFirst({
      where: {
        id: params.messageId,
        conversationId: params.conversationId,
        conversation: { tenantId: params.tenantId },
        senderType: MessageSenderType.CONTACT,
      },
      select: {
        processingStatus: true,
        reply: {
          select: {
            outboundDeliveries: { select: { status: true } },
          },
        },
      },
    });
    if (!message) throw new NotFoundException('Mensagem não encontrada');
    this.validateManualCandidate(message);
  }

  async getProcessingStatus(params: {
    tenantId: string;
    conversationId: string;
    messageId: string;
  }) {
    const message = await this.prisma.message.findFirst({
      where: {
        id: params.messageId,
        conversationId: params.conversationId,
        conversation: { tenantId: params.tenantId },
      },
      select: {
        id: true,
        processingStatus: true,
        processingAttemptCount: true,
        processingMaxAttempts: true,
        processingLastErrorCode: true,
        processingLastErrorMessage: true,
        processingStartedAt: true,
        processingCompletedAt: true,
        processingFailedAt: true,
        processingFallbackAt: true,
        processingReprocessCount: true,
        processingLastReprocessReason: true,
        processingLastReprocessedBy: true,
        processingLastReprocessedAt: true,
        processingAttempts: {
          orderBy: { attemptNumber: 'asc' },
          select: {
            attemptNumber: true,
            queueAttempt: true,
            status: true,
            errorCode: true,
            errorMessage: true,
            startedAt: true,
            finishedAt: true,
          },
        },
        reply: {
          select: {
            id: true,
            outboundDeliveries: {
              orderBy: { chunkIndex: 'asc' },
              select: {
                channel: true,
                chunkIndex: true,
                status: true,
                attemptCount: true,
                providerMessageId: true,
                lastErrorCode: true,
                sentAt: true,
              },
            },
          },
        },
      },
    });
    if (!message) throw new NotFoundException('Mensagem não encontrada');
    return message;
  }

  private async setStickyHandoff(
    tx: Prisma.TransactionClient,
    conversationId: string,
    reason: string | null,
  ): Promise<void> {
    const conversation = await tx.conversation.findUnique({
      where: { id: conversationId },
      select: { needsHandoff: true },
    });
    if (!conversation) throw new AgentJobError('INVALID_JOB', false);
    await tx.conversation.update({
      where: { id: conversationId },
      data: {
        needsHandoff: true,
        ...(conversation.needsHandoff
          ? {}
          : { handoffReason: reason ?? 'agent_processing_failed' }),
      },
    });
  }

  private validateManualCandidate(message: {
    processingStatus: MessageProcessingStatus | null;
    reply: {
      outboundDeliveries: { status: OutboundDeliveryStatus }[];
    } | null;
  }): void {
    if (message.processingStatus !== MessageProcessingStatus.FAILED) {
      throw new ConflictException({
        code: 'MESSAGE_NOT_FAILED',
        message:
          'Somente processamentos encerrados com falha podem ser refeitos.',
      });
    }
    const unsafe = message.reply?.outboundDeliveries.some(
      (delivery) =>
        delivery.status === OutboundDeliveryStatus.SENDING ||
        delivery.status === OutboundDeliveryStatus.AMBIGUOUS,
    );
    if (unsafe) {
      throw new ConflictException({
        code: 'AMBIGUOUS_DELIVERY',
        message:
          'A entrega pode ter sido aceita pelo provedor; reenvio automático recusado.',
      });
    }
  }
}
