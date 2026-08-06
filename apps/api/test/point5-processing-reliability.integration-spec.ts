/**
 * Point 5 — reliability against REAL PostgreSQL, Redis and BullMQ.
 *
 * The agent and WhatsApp provider are deterministic doubles. No OpenAI,
 * Google or Meta endpoint is contacted.
 */
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { PrismaPg } from '@prisma/adapter-pg';
import { Queue, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import {
  MessageProcessingStatus,
  OutboundDeliveryStatus,
  PrismaClient,
} from '../src/generated/prisma/client';
import type { ConversationAgentRunnerService } from '../src/conversations/conversation-agent-runner.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import {
  InboundMessageJob,
  inboundMessageJobId,
} from '../src/queue/agent-queue.constants';
import { AgentQueueService } from '../src/queue/agent-queue.service';
import { AgentJobError } from '../src/queue/agent-job.errors';
import {
  isTerminalQueueFailure,
  processAgentJob,
} from '../src/queue/agent-job-handler';
import { AgentJobRecoveryService } from '../src/queue/agent-job-recovery.service';
import { AgentWorkerModule } from '../src/queue/agent-worker.module';
import { ConversationSequencerService } from '../src/queue/conversation-sequencer.service';
import { InboundMessageProcessor } from '../src/queue/inbound-message.processor';
import { InboundMessageProcessingService } from '../src/queue/inbound-message-processing.service';
import { OutboundDeliveryService } from '../src/queue/outbound-delivery.service';
import type { WhatsAppInboundAudioService } from '../src/whatsapp/whatsapp-inbound-audio.service';
import type {
  WhatsAppChunkSendResult,
  WhatsAppSenderService,
} from '../src/whatsapp/whatsapp-sender.service';

const DATABASE_URL = process.env.DATABASE_URL;
const QUEUE_NAME = `p5-test-${randomUUID().slice(0, 8)}`;

function config(overrides: Record<string, string> = {}): ConfigService {
  const defaults: Record<string, string> = {
    AGENT_QUEUE_NAME: QUEUE_NAME,
    AGENT_JOB_MAX_ATTEMPTS: '3',
    AGENT_JOB_BACKOFF_MS: '30',
    AGENT_JOB_RETENTION_HOURS: '1',
    AGENT_FAILED_JOB_RETENTION_HOURS: '1',
    AGENT_ORDER_WAIT_MS: '15000',
    AGENT_PROCESSING_STALE_MS: '100',
    AGENT_RECOVERY_INTERVAL_MS: '1000',
    AGENT_DELIVERY_IN_FLIGHT_MS: '0',
  };
  return {
    get: (key: string, fallback?: string) =>
      overrides[key] ?? defaults[key] ?? process.env[key] ?? fallback,
  } as unknown as ConfigService;
}

class ScriptedRunner {
  calls: string[] = [];
  private readonly outcomes = new Map<
    string,
    Array<
      | { status: 'ok'; reply: null }
      | {
          status: 'ok';
          reply: {
            reply: string;
            needsHandoff: false;
            handoffReason: null;
            safetyDecision?: {
              policyVersion: string;
              category: string;
              action: string;
              source: string;
              reasonCode: string;
            };
          };
        }
      | { status: 'lock_lost' }
    >
  >();

  script(
    messageId: string,
    ...outcomes: Array<
      | { status: 'ok'; reply: null }
      | {
          status: 'ok';
          reply: {
            reply: string;
            needsHandoff: false;
            handoffReason: null;
            safetyDecision?: {
              policyVersion: string;
              category: string;
              action: string;
              source: string;
              reasonCode: string;
            };
          };
        }
      | { status: 'lock_lost' }
    >
  ): void {
    this.outcomes.set(messageId, [...outcomes]);
  }

  run = jest.fn((request: { requestId: string }) => {
    this.calls.push(request.requestId);
    const next = this.outcomes.get(request.requestId)?.shift();
    return Promise.resolve(
      next ?? {
        status: 'ok' as const,
        reply: {
          reply: `resposta ${request.requestId}`,
          needsHandoff: false as const,
          handoffReason: null,
        },
      },
    );
  });
}

class ScriptedSender {
  calls: { message: string; at: number }[] = [];
  results: WhatsAppChunkSendResult[] = [];

  sendChunk = jest.fn(
    (
      _phoneNumberId: string,
      _token: string,
      _to: string,
      message: string,
    ): Promise<WhatsAppChunkSendResult> => {
      this.calls.push({ message, at: Date.now() });
      return Promise.resolve(
        this.results.shift() ?? {
          outcome: 'sent',
          providerMessageId: `provider-${this.calls.length}`,
        },
      );
    },
  );
}

describe('Point 5 — durable processing reliability', () => {
  let prisma: PrismaClient;
  let redis: RedisService;
  let sequencer: ConversationSequencerService;
  let processing: InboundMessageProcessingService;
  let producer: AgentQueueService;
  let queue: Queue<InboundMessageJob>;
  let recovery: AgentJobRecoveryService;
  let tenantId: string;
  let conversationId: string;
  let contactId: string;

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('DATABASE_URL required');
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DATABASE_URL }),
    });
    await prisma.$connect();

    redis = new RedisService(config());
    redis.onModuleInit();
    await waitUntil(() => redis.isAvailable(), 5_000);

    sequencer = new ConversationSequencerService(redis);
    processing = new InboundMessageProcessingService(
      prisma as unknown as PrismaService,
      config(),
    );
    producer = new AgentQueueService(config(), sequencer, processing);
    producer.onModuleInit();
    queue = producer.getQueue();
    recovery = new AgentJobRecoveryService(
      config(),
      producer,
      processing,
      sequencer,
    );
  });

  afterAll(async () => {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await producer.onModuleDestroy();
    await redis.onModuleDestroy();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await queue.obliterate({ force: true }).catch(() => undefined);
    const suffix = randomUUID().slice(0, 8);
    const tenant = await prisma.tenant.create({
      data: {
        name: `p5-${suffix}`,
        slug: `p5-${suffix}`,
        vertical: 'HEALTHCARE',
        metadata: {
          whatsappConfig: {
            enabled: true,
            phoneNumberId: 'test-phone',
            apiToken: 'test-token',
          },
        },
      },
    });
    tenantId = tenant.id;
    const contact = await prisma.contact.create({
      data: {
        tenantId,
        name: 'Paciente',
        phone: `5511${suffix}`,
      },
    });
    contactId = contact.id;
    const conversation = await prisma.conversation.create({
      data: {
        tenantId,
        contactId,
        channel: 'WHATSAPP',
      },
    });
    conversationId = conversation.id;
  });

  afterEach(async () => {
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
  });

  async function createInbound(content = 'mensagem') {
    return prisma.message.create({
      data: {
        conversationId,
        senderType: 'CONTACT',
        content,
        externalId: `wamid-${randomUUID()}`,
        ...processing.initialProcessingData(),
      },
      select: { id: true },
    });
  }

  function buildProcessor(
    runner: ScriptedRunner,
    sender: ScriptedSender,
  ): InboundMessageProcessor {
    return new InboundMessageProcessor(
      prisma as unknown as PrismaService,
      runner as unknown as ConversationAgentRunnerService,
      sequencer,
      processing,
      new OutboundDeliveryService(
        prisma as unknown as PrismaService,
        sender as unknown as WhatsAppSenderService,
        config(),
      ),
      {
        transcribe: jest.fn().mockResolvedValue('áudio transcrito'),
      } as unknown as WhatsAppInboundAudioService,
      config(),
    );
  }

  function startWorker(
    processor: InboundMessageProcessor,
    concurrency = 4,
  ): {
    worker: Worker<InboundMessageJob>;
    finalizations: Promise<void>[];
  } {
    const finalizations: Promise<void>[] = [];
    const worker = new Worker<InboundMessageJob>(
      QUEUE_NAME,
      async (job) => processAgentJob(processor, job, 3),
      {
        connection: {
          host: process.env.REDIS_HOST ?? 'localhost',
          port: Number(process.env.REDIS_PORT ?? '6379'),
        },
        concurrency,
        maxStalledCount: 2,
        stalledInterval: 1_000,
      },
    );
    worker.on('failed', (job, error) => {
      if (job && isTerminalQueueFailure(job, error)) {
        finalizations.push(
          processor.finalizeQueueFailure(job.data).catch(() => undefined),
        );
      }
    });
    return { worker, finalizations };
  }

  async function closeWorker(handle: {
    worker: Worker<InboundMessageJob>;
    finalizations: Promise<void>[];
  }): Promise<void> {
    await handle.worker.close();
    await Promise.all(handle.finalizations);
  }

  async function enqueue(messageId: string) {
    return producer.enqueueInboundMessage({
      messageId,
      conversationId,
      tenantId,
    });
  }

  async function waitForStatus(
    messageId: string,
    status: MessageProcessingStatus,
  ): Promise<void> {
    await waitUntil(
      async () =>
        (
          await prisma.message.findUnique({
            where: { id: messageId },
            select: { processingStatus: true },
          })
        )?.processingStatus === status,
      20_000,
    );
  }

  it('keeps FIFO closed across an out-of-order terminal settlement', async () => {
    const first = await sequencer.takeTicket(
      tenantId,
      conversationId,
      randomUUID(),
    );
    const second = await sequencer.takeTicket(
      tenantId,
      conversationId,
      randomUUID(),
    );
    const third = await sequencer.takeTicket(
      tenantId,
      conversationId,
      randomUUID(),
    );

    await sequencer.complete(tenantId, conversationId, second.seq);
    await expect(
      sequencer.waitForTurn(tenantId, conversationId, third.seq, {
        timeoutMs: 0,
      }),
    ).resolves.toBe(false);

    await sequencer.complete(tenantId, conversationId, first.seq);
    await expect(
      sequencer.waitForTurn(tenantId, conversationId, third.seq, {
        timeoutMs: 0,
      }),
    ).resolves.toBe(true);
  });

  it('bootstraps and closes the standalone Nest worker context', async () => {
    const app = await NestFactory.createApplicationContext(AgentWorkerModule, {
      logger: ['error'],
      abortOnError: false,
    });
    try {
      expect(app.get(InboundMessageProcessor)).toBeDefined();
      expect(app.get(AgentJobRecoveryService)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('persists only the structured Point 6 safety audit on the response', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    runner.script(inbound.id, {
      status: 'ok',
      reply: {
        reply: 'Resposta segura',
        needsHandoff: false,
        handoffReason: null,
        safetyDecision: {
          policyVersion: 'medical-safety-v1',
          category: 'diagnosis_request',
          action: 'medical_refusal',
          source: 'pre_llm',
          reasonCode: 'DIAGNOSIS_REQUEST',
        },
      },
    });
    const worker = startWorker(buildProcessor(runner, new ScriptedSender()));

    try {
      await enqueue(inbound.id);
      await waitForStatus(inbound.id, MessageProcessingStatus.COMPLETED);
      const response = await prisma.message.findUnique({
        where: { inReplyToId: inbound.id },
        select: { metadata: true },
      });
      expect(response?.metadata).toEqual({
        safetyDecision: {
          policyVersion: 'medical-safety-v1',
          category: 'diagnosis_request',
          action: 'medical_refusal',
          source: 'pre_llm',
          reasonCode: 'DIAGNOSIS_REQUEST',
        },
      });
      expect(JSON.stringify(response?.metadata)).not.toContain(
        'conteúdo clínico',
      );
    } finally {
      await closeWorker(worker);
    }
  });

  it('recovers a transient agent failure with stable request_id and two audited attempts', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    runner.script(
      inbound.id,
      { status: 'ok', reply: null },
      {
        status: 'ok',
        reply: {
          reply: 'resposta recuperada',
          needsHandoff: false,
          handoffReason: null,
        },
      },
    );
    const sender = new ScriptedSender();
    const worker = startWorker(buildProcessor(runner, sender));

    try {
      await enqueue(inbound.id);
      await waitForStatus(inbound.id, MessageProcessingStatus.COMPLETED);

      const stored = await prisma.message.findUnique({
        where: { id: inbound.id },
        include: {
          processingAttempts: { orderBy: { attemptNumber: 'asc' } },
          reply: { include: { outboundDeliveries: true } },
        },
      });
      expect(runner.calls).toEqual([inbound.id, inbound.id]);
      expect(stored?.processingAttemptCount).toBe(2);
      expect(
        stored?.processingAttempts.map((attempt) => attempt.status),
      ).toEqual(['RETRY_SCHEDULED', 'SUCCEEDED']);
      expect(stored?.reply?.content).toBe('resposta recuperada');
      expect(stored?.reply?.outboundDeliveries).toHaveLength(1);
      expect(stored?.reply?.outboundDeliveries[0].status).toBe(
        OutboundDeliveryStatus.SENT,
      );
    } finally {
      await closeWorker(worker);
    }
  });

  it('retries delivery without rerunning the agent or creating a second reply', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    const sender = new ScriptedSender();
    sender.results.push(
      { outcome: 'retryable_failure', errorCode: 'HTTP_503' },
      { outcome: 'sent', providerMessageId: 'provider-retry-ok' },
    );
    const worker = startWorker(buildProcessor(runner, sender));

    try {
      await enqueue(inbound.id);
      await waitForStatus(inbound.id, MessageProcessingStatus.COMPLETED);

      const replies = await prisma.message.findMany({
        where: { inReplyToId: inbound.id },
        include: { outboundDeliveries: true },
      });
      expect(runner.calls).toEqual([inbound.id]);
      expect(sender.sendChunk).toHaveBeenCalledTimes(2);
      expect(replies).toHaveLength(1);
      expect(replies[0].outboundDeliveries).toHaveLength(1);
      expect(replies[0].outboundDeliveries[0]).toMatchObject({
        status: OutboundDeliveryStatus.SENT,
        attemptCount: 2,
        providerMessageId: 'provider-retry-ok',
      });
    } finally {
      await closeWorker(worker);
    }
  });

  it('retries a response-persistence crash with the same request_id and one reply', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    const sender = new ScriptedSender();
    const originalPersist = processing.persistResponse.bind(processing);
    const persistSpy = jest
      .spyOn(processing, 'persistResponse')
      .mockRejectedValueOnce(
        new AgentJobError('RESPONSE_PERSISTENCE_FAILED', true),
      )
      .mockImplementation((params) => originalPersist(params));
    const worker = startWorker(buildProcessor(runner, sender));

    try {
      await enqueue(inbound.id);
      await waitForStatus(inbound.id, MessageProcessingStatus.COMPLETED);
      expect(runner.calls).toEqual([inbound.id, inbound.id]);
      expect(
        await prisma.message.count({ where: { inReplyToId: inbound.id } }),
      ).toBe(1);
      expect(sender.sendChunk).toHaveBeenCalledTimes(1);
      const attempts = await prisma.messageProcessingAttempt.findMany({
        where: { messageId: inbound.id },
        orderBy: { attemptNumber: 'asc' },
      });
      expect(attempts.map((attempt) => attempt.errorCode)).toEqual([
        'RESPONSE_PERSISTENCE_FAILED',
        null,
      ]);
    } finally {
      persistSpy.mockRestore();
      await closeWorker(worker);
    }
  });

  it('never resends after the provider accepted but the DB acknowledgement crashed', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    const sender = new ScriptedSender();
    const processor = buildProcessor(runner, sender);
    const originalUpdate = prisma.outboundMessageDelivery.update.bind(
      prisma.outboundMessageDelivery,
    );
    const updateSpy = jest
      .spyOn(prisma.outboundMessageDelivery, 'update')
      .mockImplementationOnce(() =>
        Promise.reject(new Error('simulated DB crash after provider success')),
      )
      .mockImplementation((args) => originalUpdate(args));
    const worker = startWorker(processor);

    try {
      const queued = await enqueue(inbound.id);
      await waitForStatus(inbound.id, MessageProcessingStatus.FAILED);
      const stored = await prisma.message.findUnique({
        where: { id: inbound.id },
        include: {
          reply: { include: { outboundDeliveries: true } },
          processingAttempts: true,
          conversation: true,
        },
      });
      expect(sender.sendChunk).toHaveBeenCalledTimes(1);
      expect(runner.calls).toEqual([inbound.id]);
      expect(stored?.reply?.outboundDeliveries[0].status).toBe(
        OutboundDeliveryStatus.AMBIGUOUS,
      );
      expect(stored?.processingFallbackAt).not.toBeNull();
      expect(stored?.conversation.needsHandoff).toBe(true);
      expect(stored?.conversation.handoffReason).toBe(
        'whatsapp_delivery_ambiguous',
      );
      expect(stored?.processingAttempts).toHaveLength(2);
      await expect(
        producer.reprocessInboundMessage({
          messageId: inbound.id,
          conversationId,
          tenantId,
          reason: 'resultado do provedor ainda incerto',
          reprocessedBy: 'admin-test',
        }),
      ).rejects.toMatchObject({
        response: { code: 'AMBIGUOUS_DELIVERY' },
      });
      expect(await queue.getJob(queued.jobId)).toBeDefined();
    } finally {
      updateSpy.mockRestore();
      await closeWorker(worker);
    }
  });

  it('does not retry a permanent provider refusal and claims fallback once', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    const sender = new ScriptedSender();
    sender.results.push({
      outcome: 'permanent_failure',
      errorCode: 'HTTP_400',
    });
    const processor = buildProcessor(runner, sender);
    const worker = startWorker(processor);

    try {
      const queued = await enqueue(inbound.id);
      await waitForStatus(inbound.id, MessageProcessingStatus.FAILED);
      await waitUntil(async () => {
        const job = await queue.getJob(queued.jobId);
        return (await job?.getState()) === 'failed';
      }, 10_000);
      const first = await prisma.message.findUniqueOrThrow({
        where: { id: inbound.id },
      });
      await processor.finalizeQueueFailure({
        messageId: inbound.id,
        conversationId,
        tenantId,
        seq: queued.seq,
      });
      const replay = await prisma.message.findUniqueOrThrow({
        where: { id: inbound.id },
        include: { processingAttempts: true },
      });

      expect(runner.calls).toEqual([inbound.id]);
      expect(sender.sendChunk).toHaveBeenCalledTimes(1);
      expect(replay.processingAttemptCount).toBe(1);
      expect(replay.processingAttempts).toHaveLength(1);
      expect(replay.processingFallbackAt?.getTime()).toBe(
        first.processingFallbackAt?.getTime(),
      );
    } finally {
      await closeWorker(worker);
    }
  });

  it('exhausts transient attempts, stores sanitized errors and creates one handoff', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    runner.script(
      inbound.id,
      { status: 'ok', reply: null },
      { status: 'ok', reply: null },
      { status: 'ok', reply: null },
    );
    const sender = new ScriptedSender();
    const worker = startWorker(buildProcessor(runner, sender));

    try {
      await enqueue(inbound.id);
      await waitForStatus(inbound.id, MessageProcessingStatus.FAILED);
      const stored = await prisma.message.findUnique({
        where: { id: inbound.id },
        include: {
          processingAttempts: { orderBy: { attemptNumber: 'asc' } },
          conversation: true,
        },
      });
      expect(runner.calls).toEqual([inbound.id, inbound.id, inbound.id]);
      expect(stored?.processingAttemptCount).toBe(3);
      expect(
        stored?.processingAttempts.map((attempt) => attempt.status),
      ).toEqual(['RETRY_SCHEDULED', 'RETRY_SCHEDULED', 'FAILED']);
      expect(
        stored?.processingAttempts.every(
          (attempt) =>
            attempt.errorCode === 'AGENT_UNAVAILABLE' &&
            !attempt.errorMessage?.includes(inbound.id),
        ),
      ).toBe(true);
      expect(stored?.processingFallbackAt).not.toBeNull();
      expect(stored?.conversation.needsHandoff).toBe(true);
      expect(sender.sendChunk).not.toHaveBeenCalled();
    } finally {
      await closeWorker(worker);
    }
  });

  it('administratively reprocesses the same Message/reply after a safe terminal failure', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    const sender = new ScriptedSender();
    sender.results.push({
      outcome: 'permanent_failure',
      errorCode: 'HTTP_400',
    });
    const worker = startWorker(buildProcessor(runner, sender));

    try {
      const first = await enqueue(inbound.id);
      await waitForStatus(inbound.id, MessageProcessingStatus.FAILED);
      await waitUntil(async () => {
        const job = await queue.getJob(first.jobId);
        return (await job?.getState()) === 'failed';
      }, 10_000);

      sender.results.push({
        outcome: 'sent',
        providerMessageId: 'provider-after-admin',
      });
      const reprocessed = await producer.reprocessInboundMessage({
        messageId: inbound.id,
        conversationId,
        tenantId,
        reason: 'Falha do provedor validada pelo operador',
        reprocessedBy: 'admin-test',
      });
      expect(reprocessed.jobId).toBe(inboundMessageJobId(inbound.id));
      expect(reprocessed.seq).toBeGreaterThan(first.seq);
      await waitForStatus(inbound.id, MessageProcessingStatus.COMPLETED);

      const stored = await prisma.message.findUnique({
        where: { id: inbound.id },
        include: {
          reply: { include: { outboundDeliveries: true } },
          processingAttempts: true,
        },
      });
      expect(runner.calls).toEqual([inbound.id]);
      expect(
        await prisma.message.count({ where: { inReplyToId: inbound.id } }),
      ).toBe(1);
      expect(stored?.processingReprocessCount).toBe(1);
      expect(stored?.processingLastReprocessedBy).toBe('admin-test');
      expect(stored?.processingAttempts).toHaveLength(2);
      expect(stored?.reply?.outboundDeliveries[0].status).toBe(
        OutboundDeliveryStatus.SENT,
      );
    } finally {
      await closeWorker(worker);
    }
  });

  it('does not let an old Bull finalizer overwrite an administrative reset', async () => {
    const inbound = await createInbound();
    const original = await enqueue(inbound.id);
    await prisma.message.update({
      where: { id: inbound.id },
      data: {
        processingStatus: MessageProcessingStatus.PENDING_ENQUEUE,
        processingReprocessCount: 1,
      },
    });
    const processor = buildProcessor(
      new ScriptedRunner(),
      new ScriptedSender(),
    );

    await expect(
      processor.finalizeQueueFailure({
        messageId: inbound.id,
        conversationId,
        tenantId,
        seq: original.seq,
        reprocessGeneration: 0,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_JOB' });
    const stored = await prisma.message.findUniqueOrThrow({
      where: { id: inbound.id },
      select: {
        processingStatus: true,
        processingReprocessCount: true,
        processingFallbackAt: true,
      },
    });
    expect(stored).toEqual({
      processingStatus: MessageProcessingStatus.PENDING_ENQUEUE,
      processingReprocessCount: 1,
      processingFallbackAt: null,
    });
  });

  it('recovers a PostgreSQL job that disappeared from Redis', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    const sender = new ScriptedSender();
    const worker = startWorker(buildProcessor(runner, sender));

    try {
      await expect(recovery.recoverOnce()).resolves.toBe(1);
      await waitForStatus(inbound.id, MessageProcessingStatus.COMPLETED);
      expect(runner.calls).toEqual([inbound.id]);
      expect(await queue.getJob(inboundMessageJobId(inbound.id))).toBeDefined();
    } finally {
      await closeWorker(worker);
    }
  });

  it('keeps B behind A while A is retrying, then processes A before B', async () => {
    const first = await createInbound('A');
    const second = await createInbound('B');
    const runner = new ScriptedRunner();
    runner.script(
      first.id,
      { status: 'ok', reply: null },
      {
        status: 'ok',
        reply: {
          reply: 'resposta A',
          needsHandoff: false,
          handoffReason: null,
        },
      },
    );
    const sender = new ScriptedSender();
    const worker = startWorker(buildProcessor(runner, sender), 4);

    try {
      await enqueue(first.id);
      await enqueue(second.id);
      await waitForStatus(first.id, MessageProcessingStatus.COMPLETED);
      await waitForStatus(second.id, MessageProcessingStatus.COMPLETED);

      expect(runner.calls).toEqual([first.id, first.id, second.id]);
      const replies = await prisma.message.findMany({
        where: { inReplyToId: { in: [first.id, second.id] } },
        orderBy: { createdAt: 'asc' },
      });
      expect(replies.map((reply) => reply.inReplyToId)).toEqual([
        first.id,
        second.id,
      ]);
    } finally {
      await closeWorker(worker);
    }
  });

  it('two workers and duplicate enqueue still produce one reply and one provider delivery', async () => {
    const inbound = await createInbound();
    const runner = new ScriptedRunner();
    const sender = new ScriptedSender();
    const processor = buildProcessor(runner, sender);
    const workerA = startWorker(processor, 2);
    const workerB = startWorker(processor, 2);

    try {
      await Promise.all([enqueue(inbound.id), enqueue(inbound.id)]);
      await waitForStatus(inbound.id, MessageProcessingStatus.COMPLETED);
      expect(runner.calls).toEqual([inbound.id]);
      expect(sender.sendChunk).toHaveBeenCalledTimes(1);
      expect(
        await prisma.message.count({ where: { inReplyToId: inbound.id } }),
      ).toBe(1);
      expect(
        await prisma.outboundMessageDelivery.count({
          where: { message: { inReplyToId: inbound.id } },
        }),
      ).toBe(1);
    } finally {
      await closeWorker(workerA);
      await closeWorker(workerB);
    }
  });

  it('fences a superseded PostgreSQL attempt from completing the message', async () => {
    const inbound = await createInbound();
    const stale = await processing.beginAttempt({
      messageId: inbound.id,
      queueAttempt: 1,
      maxAttempts: 3,
      jobId: inboundMessageJobId(inbound.id),
    });
    const current = await processing.beginAttempt({
      messageId: inbound.id,
      queueAttempt: 2,
      maxAttempts: 3,
      jobId: inboundMessageJobId(inbound.id),
    });

    await expect(
      processing.completeAttempt({
        messageId: inbound.id,
        attemptId: stale.id,
      }),
    ).resolves.toBe(false);
    expect(
      (
        await prisma.message.findUniqueOrThrow({
          where: { id: inbound.id },
          select: { processingStatus: true },
        })
      ).processingStatus,
    ).toBe(MessageProcessingStatus.PROCESSING);

    await expect(
      processing.completeAttempt({
        messageId: inbound.id,
        attemptId: current.id,
      }),
    ).resolves.toBe(true);
    const stored = await prisma.message.findUniqueOrThrow({
      where: { id: inbound.id },
      include: {
        processingAttempts: { orderBy: { attemptNumber: 'asc' } },
      },
    });
    expect(stored.processingStatus).toBe(MessageProcessingStatus.COMPLETED);
    expect(stored.processingAttempts.map((attempt) => attempt.status)).toEqual([
      'ABANDONED',
      'SUCCEEDED',
    ]);
  });

  it('abandons a stale started attempt and resumes after worker restart', async () => {
    const inbound = await createInbound();
    await prisma.message.update({
      where: { id: inbound.id },
      data: {
        processingStatus: MessageProcessingStatus.PROCESSING,
        processingAttemptCount: 1,
        processingStartedAt: new Date(Date.now() - 60_000),
      },
    });
    await prisma.messageProcessingAttempt.create({
      data: {
        messageId: inbound.id,
        attemptNumber: 1,
        queueAttempt: 1,
        jobId: inboundMessageJobId(inbound.id),
      },
    });

    const runner = new ScriptedRunner();
    const sender = new ScriptedSender();
    const worker = startWorker(buildProcessor(runner, sender));
    try {
      await expect(recovery.recoverOnce()).resolves.toBe(1);
      await waitForStatus(inbound.id, MessageProcessingStatus.COMPLETED);
      const attempts = await prisma.messageProcessingAttempt.findMany({
        where: { messageId: inbound.id },
        orderBy: { attemptNumber: 'asc' },
      });
      expect(attempts.map((attempt) => attempt.status)).toEqual([
        'ABANDONED',
        'SUCCEEDED',
      ]);
      expect(runner.calls).toEqual([inbound.id]);
    } finally {
      await closeWorker(worker);
    }
  });
});

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error('condition not satisfied before deadline');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
