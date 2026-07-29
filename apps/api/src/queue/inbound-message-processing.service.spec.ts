/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/unbound-method */
import { ConflictException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  MessageProcessingAttemptStatus,
  MessageProcessingStatus,
  OutboundDeliveryStatus,
} from '../generated/prisma/enums';
import type { PrismaService } from '../prisma/prisma.service';
import { AgentJobError } from './agent-job.errors';
import { InboundMessageProcessingService } from './inbound-message-processing.service';

function build(
  options: {
    maxAttempts?: string;
    transaction?: (input: unknown) => unknown;
  } = {},
) {
  const tx = {
    message: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
    messageProcessingAttempt: {
      update: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
    conversation: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    outboundMessageDelivery: {
      updateMany: jest.fn(),
    },
  };
  const prisma = {
    ...tx,
    message: {
      ...tx.message,
      findFirst: jest.fn(),
    },
    $transaction: jest.fn(async (input: unknown) => {
      if (options.transaction) return options.transaction(input);
      if (typeof input === 'function') {
        return (input as (client: typeof tx) => unknown)(tx);
      }
      return Promise.all(input as Promise<unknown>[]);
    }),
  } as unknown as PrismaService & Record<string, any>;
  const config = {
    get: jest.fn(
      (_key: string, fallback?: string) => options.maxAttempts ?? fallback,
    ),
  } as unknown as ConfigService;
  return {
    subject: new InboundMessageProcessingService(prisma, config),
    prisma,
    tx,
  };
}

describe('InboundMessageProcessingService', () => {
  it('uses a validated attempt budget in initial persisted state', () => {
    expect(build({ maxAttempts: '5' }).subject.initialProcessingData()).toEqual(
      {
        processingStatus: MessageProcessingStatus.PENDING_ENQUEUE,
        processingMaxAttempts: 5,
      },
    );
    expect(
      build({ maxAttempts: 'invalid' }).subject.configuredMaxAttempts(),
    ).toBe(3);
  });

  it('does not enqueue a message whose durable state is already final', async () => {
    const { subject, prisma } = build();
    prisma.message.findFirst.mockResolvedValue({
      processingStatus: MessageProcessingStatus.COMPLETED,
      processingReprocessCount: 0,
    });

    await expect(
      subject.prepareForEnqueue({
        messageId: 'message-1',
        conversationId: 'conversation-1',
        tenantId: 'tenant-1',
      }),
    ).resolves.toEqual({
      shouldEnqueue: false,
      reprocessGeneration: 0,
    });
    expect(prisma.message.update).not.toHaveBeenCalled();
  });

  it('creates an append-only attempt and abandons an interrupted predecessor', async () => {
    const { subject, tx } = build();
    tx.message.findUnique.mockResolvedValue({
      processingStatus: MessageProcessingStatus.QUEUED,
      processingAttemptCount: 0,
      reply: null,
    });
    tx.message.update.mockResolvedValue({ processingAttemptCount: 1 });
    tx.messageProcessingAttempt.create.mockResolvedValue({ id: 'attempt-1' });

    await expect(
      subject.beginAttempt({
        messageId: 'message-1',
        queueAttempt: 1,
        maxAttempts: 3,
        jobId: 'stable-job',
      }),
    ).resolves.toEqual({
      id: 'attempt-1',
      number: 1,
      alreadyCompleted: false,
      response: null,
    });
    expect(tx.messageProcessingAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: MessageProcessingAttemptStatus.STARTED,
        }),
        data: expect.objectContaining({
          status: MessageProcessingAttemptStatus.ABANDONED,
          errorCode: 'JOB_STALLED',
        }),
      }),
    );
    expect(tx.message.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          processingStatus: MessageProcessingStatus.PROCESSING,
          processingAttemptCount: { increment: 1 },
        }),
      }),
    );
  });

  it('replays a completed row without creating another attempt', async () => {
    const { subject, tx } = build();
    tx.message.findUnique.mockResolvedValue({
      processingStatus: MessageProcessingStatus.COMPLETED,
      processingAttemptCount: 2,
      reply: { id: 'reply-1', content: 'resposta' },
    });

    await expect(
      subject.beginAttempt({
        messageId: 'message-1',
        queueAttempt: 3,
        maxAttempts: 3,
        jobId: 'stable-job',
      }),
    ).resolves.toEqual({
      id: '',
      number: 2,
      alreadyCompleted: true,
      response: { id: 'reply-1', content: 'resposta' },
    });
    expect(tx.message.update).not.toHaveBeenCalled();
    expect(tx.messageProcessingAttempt.create).not.toHaveBeenCalled();
  });

  it('refuses to complete an attempt already superseded by another worker', async () => {
    const { subject, tx } = build();
    tx.messageProcessingAttempt.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      subject.completeAttempt({
        messageId: 'message-1',
        attemptId: 'stale-attempt',
      }),
    ).resolves.toBe(false);

    expect(tx.message.updateMany).not.toHaveBeenCalled();
  });

  it('persists at most one response for an inbound message', async () => {
    const { subject, tx } = build();
    tx.message.findUnique.mockResolvedValue({ reply: null });
    tx.message.create.mockResolvedValue({
      id: 'reply-1',
      content: 'resposta',
    });

    await expect(
      subject.persistResponse({
        inboundMessageId: 'message-1',
        conversationId: 'conversation-1',
        content: 'resposta',
        needsHandoff: false,
        handoffReason: null,
        safetyDecision: {
          policyVersion: 'medical-safety-v1',
          category: 'none',
          action: 'allow',
          source: 'pre_llm',
          reasonCode: 'NO_SAFETY_SIGNAL',
        },
      }),
    ).resolves.toEqual({ id: 'reply-1', content: 'resposta' });
    expect(tx.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          inReplyToId: 'message-1',
          metadata: {
            safetyDecision: {
              policyVersion: 'medical-safety-v1',
              category: 'none',
              action: 'allow',
              source: 'pre_llm',
              reasonCode: 'NO_SAFETY_SIGNAL',
            },
          },
        }),
      }),
    );
  });

  it('converges a concurrent unique-key race on the already persisted response', async () => {
    const { subject, prisma } = build({
      transaction: () =>
        Promise.reject(Object.assign(new Error('unique'), { code: 'P2002' })),
    });
    prisma.message.findUnique.mockResolvedValue({
      id: 'reply-winner',
      content: 'resposta vencedora',
    });

    await expect(
      subject.persistResponse({
        inboundMessageId: 'message-1',
        conversationId: 'conversation-1',
        content: 'outra resposta',
        needsHandoff: false,
        handoffReason: null,
      }),
    ).resolves.toEqual({
      id: 'reply-winner',
      content: 'resposta vencedora',
    });
  });

  it('records a transient failure without producing terminal fallback', async () => {
    const { subject, tx } = build();
    tx.message.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      subject.failAttempt({
        messageId: 'message-1',
        conversationId: 'conversation-1',
        attemptId: 'attempt-1',
        error: new AgentJobError('AGENT_UNAVAILABLE', true),
        final: false,
      }),
    ).resolves.toBe(false);
    expect(tx.messageProcessingAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: MessageProcessingAttemptStatus.RETRY_SCHEDULED,
        }),
      }),
    );
    expect(tx.conversation.update).not.toHaveBeenCalled();
  });

  it('creates the terminal handoff exactly once after attempts are exhausted', async () => {
    const { subject, tx } = build();
    tx.message.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    tx.conversation.findUnique.mockResolvedValue({ needsHandoff: false });

    await expect(
      subject.failAttempt({
        messageId: 'message-1',
        conversationId: 'conversation-1',
        attemptId: 'attempt-3',
        error: new AgentJobError('AGENT_UNAVAILABLE', true),
        final: true,
      }),
    ).resolves.toBe(true);
    expect(tx.conversation.update).toHaveBeenCalledTimes(1);
    expect(tx.conversation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          needsHandoff: true,
          handoffReason: 'agent_processing_failed',
        }),
      }),
    );
  });

  it('does not duplicate a fallback already claimed by another finalizer', async () => {
    const { subject, tx } = build();
    tx.message.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(
      subject.failAttempt({
        messageId: 'message-1',
        conversationId: 'conversation-1',
        attemptId: null,
        error: new AgentJobError('JOB_STALLED', false),
        final: true,
      }),
    ).resolves.toBe(false);
    expect(tx.conversation.update).not.toHaveBeenCalled();
  });

  it('refuses manual reprocessing when provider delivery is ambiguous', async () => {
    const { subject, prisma } = build();
    prisma.message.findFirst.mockResolvedValue({
      processingStatus: MessageProcessingStatus.FAILED,
      reply: {
        id: 'reply-1',
        outboundDeliveries: [{ status: OutboundDeliveryStatus.AMBIGUOUS }],
      },
    });

    await expect(
      subject.resetForManualReprocess({
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        reason: 'auditoria',
        reprocessedBy: 'admin-1',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
