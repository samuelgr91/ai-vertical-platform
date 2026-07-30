/**
 * Point 4 — the webhook stops waiting for the agent, proven against REAL
 * PostgreSQL and REAL Redis (BullMQ included).
 *
 * These tests answer, by inspecting the database and the queue:
 *
 *   does one delivery produce exactly one Message and one job?
 *   does the HTTP path finish while the agent is still blocked?
 *   are two messages of one conversation processed in order, never overlapped?
 *   do different conversations run in parallel?
 *   does a failed enqueue avoid reporting false success?
 *
 * The agent itself is a controllable stub — no OpenAI, no Meta, no Google.
 *
 * Requires DATABASE_URL + REDIS_HOST/REDIS_PORT (docker compose provides both).
 * Run: pnpm --filter api test:integration
 */
import { ConfigService } from '@nestjs/config';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { Queue, Worker } from 'bullmq';
import request from 'supertest';
import { PrismaClient } from '../src/generated/prisma/client';
import { AgentQueueService } from '../src/queue/agent-queue.service';
import { ConversationSequencerService } from '../src/queue/conversation-sequencer.service';
import { InboundMessageProcessor } from '../src/queue/inbound-message.processor';
import { InboundMessageProcessingService } from '../src/queue/inbound-message-processing.service';
import { OutboundDeliveryService } from '../src/queue/outbound-delivery.service';
import { processAgentJob } from '../src/queue/agent-job-handler';
import {
  InboundMessageJob,
  inboundMessageJobId,
} from '../src/queue/agent-queue.constants';
import { RedisService } from '../src/redis/redis.service';
import type { ConversationAgentRunnerService } from '../src/conversations/conversation-agent-runner.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { WhatsAppInboundAudioService } from '../src/whatsapp/whatsapp-inbound-audio.service';
import type { WhatsAppSenderService } from '../src/whatsapp/whatsapp-sender.service';
import { WebhooksController } from '../src/webhooks/webhooks.controller';
import {
  WebhookEnqueueError,
  WebhooksService,
} from '../src/webhooks/webhooks.service';
import { MetaWebhookSignatureGuard } from '../src/webhooks/meta-webhook-signature.guard';
import { WebhookRateLimitGuard } from '../src/webhooks/webhook-rate-limit.guard';
import { MetricsService } from '../src/observability/metrics.service';
import { ObservabilityContextService } from '../src/observability/observability-context.service';
import { ObservabilityEventService } from '../src/observability/observability-event.service';

const DATABASE_URL = process.env.DATABASE_URL;
const QUEUE = `p4-test-${randomUUID().slice(0, 8)}`;

function makeConfig(overrides: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string, fallback?: string) =>
      overrides[key] ?? process.env[key] ?? fallback,
  } as unknown as ConfigService;
}

/** Agent stub whose completion the test controls. */
class ControllableRunner {
  calls: {
    conversationId: string;
    requestId: string;
    history: { role: string; content: string }[];
    at: number;
  }[] = [];
  finished: string[] = [];
  private gate: Promise<void> = Promise.resolve();
  private release: (() => void) | null = null;

  /** Make every subsequent run block until `open()` is called. */
  block(): void {
    this.gate = new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }
  open(): void {
    this.release?.();
    this.release = null;
    this.gate = Promise.resolve();
  }

  run = jest.fn(
    async (req: {
      conversationId: string;
      requestId: string;
      history: { role: string; content: string }[];
    }) => {
      this.calls.push({
        conversationId: req.conversationId,
        requestId: req.requestId,
        history: req.history,
        at: Date.now(),
      });
      await this.gate;
      this.finished.push(req.requestId);
      return {
        status: 'ok' as const,
        reply: {
          reply: `resposta para ${req.requestId}`,
          needsHandoff: false,
          handoffReason: null,
        },
      };
    },
  );
}

describe('Point 4 — webhook queue with real Postgres + Redis', () => {
  let prisma: PrismaClient;
  let redis: RedisService;
  let sequencer: ConversationSequencerService;
  let queueService: AgentQueueService;
  let processing: InboundMessageProcessingService;
  let inspectQueue: Queue<InboundMessageJob>;
  let observability: ObservabilityContextService;
  let metrics: MetricsService;
  let events: ObservabilityEventService;

  let tenantId: string;
  let tenantSlug: string;
  let contactId: string;
  let contactPhone: string;
  let conversationId: string;

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('DATABASE_URL required');
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DATABASE_URL }),
    });
    await prisma.$connect();

    redis = new RedisService(makeConfig());
    redis.onModuleInit();
    await new Promise((r) => setTimeout(r, 300));

    sequencer = new ConversationSequencerService(redis);
    observability = new ObservabilityContextService();
    metrics = new MetricsService();
    events = new ObservabilityEventService(
      prisma as unknown as PrismaService,
      observability,
      metrics,
    );
    processing = new InboundMessageProcessingService(
      prisma as unknown as PrismaService,
      makeConfig({ AGENT_JOB_MAX_ATTEMPTS: '3' }),
    );
    queueService = new AgentQueueService(
      makeConfig({ AGENT_QUEUE_NAME: QUEUE }),
      sequencer,
      processing,
      observability,
      metrics,
      events,
    );
    queueService.onModuleInit();
    inspectQueue = queueService.getQueue();
  });

  afterAll(async () => {
    await inspectQueue.obliterate({ force: true }).catch(() => undefined);
    await queueService.onModuleDestroy();
    await prisma.$disconnect();
    await redis.onModuleDestroy();
  });

  beforeEach(async () => {
    // Start from an empty queue. Some tests deliberately enqueue without ever
    // starting a worker, so leftovers would otherwise be picked up by the
    // next test's worker and counted as its own work.
    await inspectQueue.obliterate({ force: true }).catch(() => undefined);

    const suffix = randomUUID().slice(0, 8);
    const tenant = await prisma.tenant.create({
      data: {
        name: `p4-${suffix}`,
        slug: `p4-${suffix}`,
        vertical: 'HEALTHCARE',
        metadata: {
          whatsappConfig: {
            enabled: true,
            phoneNumberId: 'test-phone-id',
            apiToken: 'test-token',
            verifyToken: 'test-verify',
          },
        },
      },
    });
    tenantId = tenant.id;
    tenantSlug = tenant.slug;
    contactPhone = `5531${suffix}`;
    const contact = await prisma.contact.create({
      data: { tenantId, name: 'Paciente', phone: contactPhone },
    });
    contactId = contact.id;
    const conv = await prisma.conversation.create({
      data: { tenantId, contactId, channel: 'WHATSAPP' },
    });
    conversationId = conv.id;
  });

  afterEach(async () => {
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
  });

  async function storeInbound(content: string, conv = conversationId) {
    return prisma.message.create({
      data: { conversationId: conv, senderType: 'CONTACT', content },
      select: { id: true },
    });
  }

  function webhookPayload(externalId: string, content: string) {
    return {
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ profile: { name: 'Paciente' } }],
                messages: [
                  {
                    id: externalId,
                    from: contactPhone,
                    type: 'text',
                    text: { body: content },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
  }

  function buildWebhooks(): WebhooksService {
    return new WebhooksService(
      prisma as unknown as PrismaService,
      queueService,
      processing,
      observability,
      events,
    );
  }

  function buildProcessor(
    runner: ControllableRunner,
    sender?: { sendChunk: jest.Mock },
  ) {
    const whatsappSender = sender ?? {
      sendChunk: jest.fn().mockResolvedValue({
        outcome: 'sent',
        providerMessageId: 'wamid-test',
      }),
    };
    return new InboundMessageProcessor(
      prisma as unknown as PrismaService,
      runner as unknown as ConversationAgentRunnerService,
      sequencer,
      processing,
      new OutboundDeliveryService(
        prisma as unknown as PrismaService,
        whatsappSender as unknown as WhatsAppSenderService,
        makeConfig(),
      ),
      {
        transcribe: jest.fn().mockResolvedValue('áudio transcrito'),
      } as unknown as WhatsAppInboundAudioService,
      makeConfig({ AGENT_ORDER_WAIT_MS: '15000' }),
      observability,
      metrics,
      events,
    );
  }

  function startWorker(
    processor: InboundMessageProcessor,
    concurrency = 4,
  ): Worker<InboundMessageJob> {
    return new Worker<InboundMessageJob>(
      QUEUE,
      async (job) =>
        observability.run(
          observability.createRoot('agent-worker', {
            requestId: job.data.messageId,
          }),
          () => processAgentJob(processor, job, 3),
        ),
      {
        connection: {
          host: process.env.REDIS_HOST ?? 'localhost',
          port: Number(process.env.REDIS_PORT ?? '6379'),
        },
        concurrency,
      },
    );
  }

  // ── Producer ──────────────────────────────────────────────────────────

  it('enqueues exactly one durable job carrying only identifiers', async () => {
    const msg = await storeInbound('oi');
    const { jobId } = await queueService.enqueueInboundMessage({
      messageId: msg.id,
      conversationId,
      tenantId,
    });

    const job = await inspectQueue.getJob(jobId);
    expect(job).toBeDefined();
    expect(job!.data).toEqual({
      messageId: msg.id,
      conversationId,
      tenantId,
      seq: 1,
      reprocessGeneration: 0,
    });
    // No history, no clinical text, no credentials landed in Redis.
    expect(JSON.stringify(job!.data)).not.toContain('oi');
  });

  it('a redelivery of the same message does not create a second job', async () => {
    const msg = await storeInbound('oi');
    await queueService.enqueueInboundMessage({
      messageId: msg.id,
      conversationId,
      tenantId,
    });
    await queueService.enqueueInboundMessage({
      messageId: msg.id,
      conversationId,
      tenantId,
    });

    const waiting = await inspectQueue.getJobs([
      'waiting',
      'delayed',
      'active',
    ]);
    const mine = waiting.filter((j) => j.data.messageId === msg.id);
    expect(mine).toHaveLength(1);
    expect(mine[0].id).toBe(inboundMessageJobId(msg.id));
  });

  // ── The whole point: the request does not wait for the agent ──────────

  it('two simultaneous deliveries of one externalId create one Message and one job', async () => {
    const webhooks = buildWebhooks();
    const externalId = `wamid-${randomUUID()}`;

    await Promise.all([
      webhooks.handleWhatsAppMessage(
        tenantSlug,
        webhookPayload(externalId, 'mensagem duplicada'),
      ),
      webhooks.handleWhatsAppMessage(
        tenantSlug,
        webhookPayload(externalId, 'mensagem duplicada'),
      ),
    ]);

    const messages = await prisma.message.findMany({
      where: { externalId },
      select: { id: true },
    });
    expect(messages).toHaveLength(1);

    const jobs = await inspectQueue.getJobs(['waiting', 'active', 'delayed']);
    expect(
      jobs.filter((job) => job.data.messageId === messages[0].id),
    ).toHaveLength(1);
  });

  it('reuses the original ticket after enqueue failure and preserves A then B', async () => {
    const webhooks = buildWebhooks();
    const add = jest.spyOn(inspectQueue, 'add');
    add.mockRejectedValueOnce(new Error('simulated BullMQ failure'));
    const firstExternalId = `wamid-a-${randomUUID()}`;
    const secondExternalId = `wamid-b-${randomUUID()}`;

    try {
      await expect(
        webhooks.handleWhatsAppMessage(
          tenantSlug,
          webhookPayload(firstExternalId, 'A'),
        ),
      ).rejects.toBeInstanceOf(WebhookEnqueueError);
      expect(
        await prisma.message.count({ where: { externalId: firstExternalId } }),
      ).toBe(1);

      await webhooks.handleWhatsAppMessage(
        tenantSlug,
        webhookPayload(firstExternalId, 'A'),
      );
      await webhooks.handleWhatsAppMessage(
        tenantSlug,
        webhookPayload(secondExternalId, 'B'),
      );

      const inbound = await prisma.message.findMany({
        where: { externalId: { in: [firstExternalId, secondExternalId] } },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      const jobs = await inspectQueue.getJobs(['waiting', 'active', 'delayed']);
      const firstJob = jobs.find((job) => job.data.messageId === inbound[0].id);
      const secondJob = jobs.find(
        (job) => job.data.messageId === inbound[1].id,
      );
      expect(firstJob?.data.seq).toBe(1);
      expect(secondJob?.data.seq).toBe(2);

      const runner = new ControllableRunner();
      const worker = startWorker(buildProcessor(runner), 4);
      try {
        await waitUntil(
          async () =>
            (await prisma.message.count({
              where: { conversationId, senderType: 'AGENT' },
            })) === 2,
          20_000,
        );
        expect(runner.finished).toEqual(inbound.map((message) => message.id));
      } finally {
        await worker.close();
      }
    } finally {
      add.mockRestore();
    }
  });

  it('POST webhook returns while the worker agent is still blocked', async () => {
    const runner = new ControllableRunner();
    runner.block();
    const worker = startWorker(buildProcessor(runner));
    const module = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [{ provide: WebhooksService, useValue: buildWebhooks() }],
    })
      .overrideGuard(MetaWebhookSignatureGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WebhookRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const app: INestApplication = module.createNestApplication();
    await app.init();

    try {
      const externalId = `wamid-http-${randomUUID()}`;
      // Nest's platform-agnostic getHttpServer() is intentionally typed as any.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      await request(app.getHttpServer())
        .post(`/webhooks/whatsapp/${tenantSlug}`)
        .send(webhookPayload(externalId, 'quero marcar'))
        .expect(200, { ok: true });

      await waitUntil(() => runner.calls.length === 1, 10_000);
      expect(runner.finished).toHaveLength(0);

      runner.open();
      await waitUntil(
        async () =>
          (await prisma.message.count({
            where: { conversationId, senderType: 'AGENT' },
          })) === 1,
        10_000,
      );
    } finally {
      runner.open();
      await worker.close();
      await app.close();
    }
  });

  it('preserves one correlation and trace from webhook through the real queue and worker', async () => {
    const correlationId = `point9-${randomUUID()}`;
    const traceId = randomUUID().replaceAll('-', '');
    const externalId = `wamid-observability-${randomUUID()}`;
    const root = observability.createRoot('core-api', {
      correlationId,
      traceparent: `00-${traceId}-0123456789abcdef-01`,
    });

    await observability.run(root, () =>
      buildWebhooks().handleWhatsAppMessage(
        tenantSlug,
        webhookPayload(externalId, 'mensagem clínica que não deve ir ao log'),
      ),
    );

    const inbound = await prisma.message.findUniqueOrThrow({
      where: { externalId },
      select: {
        id: true,
        correlationId: true,
        traceId: true,
      },
    });
    expect(inbound).toEqual(
      expect.objectContaining({ correlationId, traceId }),
    );

    const worker = startWorker(buildProcessor(new ControllableRunner()));
    try {
      await waitUntil(
        async () =>
          (await prisma.agentObservabilityEvent.count({
            where: {
              messageId: inbound.id,
              eventCode: 'worker.attempt.completed',
            },
          })) === 1,
        20_000,
      );

      const timeline = await prisma.agentObservabilityEvent.findMany({
        where: { messageId: inbound.id },
        orderBy: { createdAt: 'asc' },
      });
      expect(timeline.map((event) => event.eventCode)).toEqual(
        expect.arrayContaining([
          'webhook.message.persisted',
          'queue.enqueue.completed',
          'worker.attempt.started',
          'worker.attempt.completed',
        ]),
      );
      expect(
        timeline.every(
          (event) =>
            event.correlationId === correlationId &&
            event.traceId === traceId &&
            event.requestId === inbound.id &&
            event.conversationId === conversationId &&
            event.tenantId === tenantId,
        ),
      ).toBe(true);

      const persisted = JSON.stringify(timeline);
      expect(persisted).not.toContain('mensagem clínica');
      expect(persisted).not.toContain('test-token');

      const response = await prisma.message.findFirstOrThrow({
        where: {
          conversationId,
          senderType: 'AGENT',
          correlationId,
        },
        select: { correlationId: true, traceId: true },
      });
      expect(response).toEqual({ correlationId, traceId });
    } finally {
      await worker.close();
    }
  });

  it('redacts operational attributes and prunes only events beyond retention', async () => {
    const root = observability.createRoot('core-api', {
      correlationId: `point9-retention-${randomUUID()}`,
    });
    const oldId = await observability.run(root, async () => {
      observability.enrich({
        tenantId,
        conversationId,
        vertical: 'HEALTHCARE',
      });
      return events.record({
        eventCode: 'observability.retention.fixture',
        stage: 'audit',
        outcome: 'success',
        attributes: {
          attempt: 1,
          content: 'conteúdo clínico proibido',
          apiToken: 'segredo-proibido',
        },
      });
    });
    expect(oldId).not.toBeNull();
    await prisma.agentObservabilityEvent.update({
      where: { id: oldId! },
      data: { createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) },
    });

    const recent = await events.record({
      tenantId,
      conversationId,
      eventCode: 'observability.retention.recent',
      stage: 'audit',
      outcome: 'success',
      attributes: { attempt: 2 },
    });
    const storedOld = await prisma.agentObservabilityEvent.findUniqueOrThrow({
      where: { id: oldId! },
      select: { attributes: true },
    });
    expect(storedOld.attributes).toEqual({ attempt: 1 });

    await expect(events.pruneOlderThan(30)).resolves.toBeGreaterThanOrEqual(1);
    expect(
      await prisma.agentObservabilityEvent.findUnique({
        where: { id: oldId! },
      }),
    ).toBeNull();
    expect(
      await prisma.agentObservabilityEvent.findUnique({
        where: { id: recent! },
      }),
    ).not.toBeNull();
  });

  it('the enqueue returns while the agent is still blocked', async () => {
    const runner = new ControllableRunner();
    runner.block(); // the agent will not finish until we say so
    const worker = startWorker(buildProcessor(runner));

    try {
      const msg = await storeInbound('quero marcar');

      // This is the work the HTTP request does. It must complete on its own.
      await queueService.enqueueInboundMessage({
        messageId: msg.id,
        conversationId,
        tenantId,
      });

      // Wait until the worker has actually entered the agent call, proving
      // the request finished while the agent is mid-flight — no timing
      // assumption, an explicit barrier.
      await waitUntil(() => runner.calls.length === 1, 10_000);
      expect(runner.finished).toHaveLength(0);

      // No reply exists yet, so nothing was answered synchronously.
      const repliesBefore = await prisma.message.count({
        where: { conversationId, senderType: 'AGENT' },
      });
      expect(repliesBefore).toBe(0);

      runner.open();
      await waitUntil(
        async () =>
          (await prisma.message.count({
            where: { conversationId, senderType: 'AGENT' },
          })) === 1,
        10_000,
      );
    } finally {
      runner.open();
      await worker.close();
    }
  });

  it('POST webhook returns 503 on enqueue failure and redelivery reuses the Message', async () => {
    const add = jest.spyOn(inspectQueue, 'add');
    add.mockRejectedValueOnce(new Error('simulated BullMQ failure'));
    const module = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [{ provide: WebhooksService, useValue: buildWebhooks() }],
    })
      .overrideGuard(MetaWebhookSignatureGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WebhookRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const app: INestApplication = module.createNestApplication();
    await app.init();
    const externalId = `wamid-http-retry-${randomUUID()}`;

    try {
      // Nest's platform-agnostic getHttpServer() is intentionally typed as any.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      await request(app.getHttpServer())
        .post(`/webhooks/whatsapp/${tenantSlug}`)
        .send(webhookPayload(externalId, 'quero marcar'))
        .expect(503);

      expect(await prisma.message.count({ where: { externalId } })).toBe(1);

      // The same Meta delivery retries the same Message and stable jobId.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      await request(app.getHttpServer())
        .post(`/webhooks/whatsapp/${tenantSlug}`)
        .send(webhookPayload(externalId, 'quero marcar'))
        .expect(200, { ok: true });

      const messages = await prisma.message.findMany({
        where: { externalId },
        select: { id: true },
      });
      expect(messages).toHaveLength(1);
      const jobs = await inspectQueue.getJobs(['waiting', 'active', 'delayed']);
      expect(
        jobs.filter((job) => job.data.messageId === messages[0].id),
      ).toHaveLength(1);
    } finally {
      add.mockRestore();
      await app.close();
    }
  });

  // ── Ordering and parallelism ──────────────────────────────────────────

  it('processes two messages of one conversation in order, without overlap', async () => {
    const runner = new ControllableRunner();
    // Concurrency 4 on purpose: ordering must come from the sequencer, not
    // from a serialised worker.
    const worker = startWorker(buildProcessor(runner), 4);

    try {
      const first = await storeInbound('primeira');
      const second = await storeInbound('segunda');

      await queueService.enqueueInboundMessage({
        messageId: first.id,
        conversationId,
        tenantId,
      });
      await queueService.enqueueInboundMessage({
        messageId: second.id,
        conversationId,
        tenantId,
      });

      await waitUntil(() => runner.finished.length === 2, 20_000);

      // A before B — the acceptance order is preserved.
      expect(runner.finished).toEqual([first.id, second.id]);

      // And they never overlapped: the second only started after the first
      // finished (the stub records entry order too).
      expect(runner.calls.map((c) => c.requestId)).toEqual([
        first.id,
        second.id,
      ]);
      expect(
        runner.calls[0].history.some((item) => item.content === 'segunda'),
      ).toBe(false);
      expect(runner.calls[1].history).toEqual(
        expect.arrayContaining([
          { role: 'user', content: 'primeira' },
          {
            role: 'assistant',
            content: `resposta para ${first.id}`,
          },
        ]),
      );
    } finally {
      await worker.close();
    }
  });

  it('runs different conversations in parallel', async () => {
    const runner = new ControllableRunner();
    runner.block();
    const worker = startWorker(buildProcessor(runner), 4);

    try {
      const otherConv = await prisma.conversation.create({
        data: { tenantId, contactId, channel: 'WHATSAPP' },
      });
      const a = await storeInbound('conversa A', conversationId);
      const b = await storeInbound('conversa B', otherConv.id);

      await queueService.enqueueInboundMessage({
        messageId: a.id,
        conversationId,
        tenantId,
      });
      await queueService.enqueueInboundMessage({
        messageId: b.id,
        conversationId: otherConv.id,
        tenantId,
      });

      // Both enter the agent while both are blocked — they are not waiting on
      // each other, which a per-conversation gate must allow.
      await waitUntil(() => runner.calls.length === 2, 15_000);
      expect(new Set(runner.calls.map((c) => c.conversationId)).size).toBe(2);

      runner.open();
      await waitUntil(() => runner.finished.length === 2, 15_000);
    } finally {
      runner.open();
      await worker.close();
    }
  });

  it('keeps tenants isolated: one tenant blocked does not stall another', async () => {
    const runner = new ControllableRunner();
    runner.block();
    const worker = startWorker(buildProcessor(runner), 4);

    const suffix = randomUUID().slice(0, 8);
    const tenant2 = await prisma.tenant.create({
      data: {
        name: `p4b-${suffix}`,
        slug: `p4b-${suffix}`,
        vertical: 'HEALTHCARE',
        metadata: {
          whatsappConfig: {
            enabled: true,
            phoneNumberId: 'test-phone-id',
            apiToken: 'test-token',
          },
        },
      },
    });
    try {
      const contact2 = await prisma.contact.create({
        data: { tenantId: tenant2.id, name: 'Outro', phone: `5541${suffix}` },
      });
      const conv2 = await prisma.conversation.create({
        data: {
          tenantId: tenant2.id,
          contactId: contact2.id,
          channel: 'WHATSAPP',
        },
      });

      const a = await storeInbound('tenant 1');
      const b = await prisma.message.create({
        data: {
          conversationId: conv2.id,
          senderType: 'CONTACT',
          content: 'tenant 2',
        },
        select: { id: true },
      });

      await queueService.enqueueInboundMessage({
        messageId: a.id,
        conversationId,
        tenantId,
      });
      await queueService.enqueueInboundMessage({
        messageId: b.id,
        conversationId: conv2.id,
        tenantId: tenant2.id,
      });

      await waitUntil(() => runner.calls.length === 2, 15_000);
      runner.open();
      await waitUntil(() => runner.finished.length === 2, 15_000);
    } finally {
      runner.open();
      await worker.close();
      await prisma.tenant.deleteMany({ where: { id: tenant2.id } });
    }
  });

  it('two workers do not break the order of one conversation', async () => {
    const runner = new ControllableRunner();
    const processor = buildProcessor(runner);
    // Two independent workers, exactly like two replicas.
    const w1 = startWorker(processor, 2);
    const w2 = startWorker(processor, 2);

    try {
      const ids: string[] = [];
      for (const text of ['m1', 'm2', 'm3']) {
        const m = await storeInbound(text);
        ids.push(m.id);
        await queueService.enqueueInboundMessage({
          messageId: m.id,
          conversationId,
          tenantId,
        });
      }

      await waitUntil(() => runner.finished.length === 3, 30_000);
      expect(runner.finished).toEqual(ids);
    } finally {
      await w1.close();
      await w2.close();
    }
  });

  // ── Worker behaviour ──────────────────────────────────────────────────

  it('a job enqueued before the worker exists is processed when it starts', async () => {
    const msg = await storeInbound('mensagem em espera');
    await queueService.enqueueInboundMessage({
      messageId: msg.id,
      conversationId,
      tenantId,
    });

    // Nothing consumed it yet.
    const before = await prisma.message.count({
      where: { conversationId, senderType: 'AGENT' },
    });
    expect(before).toBe(0);

    const runner = new ControllableRunner();
    const worker = startWorker(buildProcessor(runner));
    try {
      await waitUntil(
        async () =>
          (await prisma.message.count({
            where: { conversationId, senderType: 'AGENT' },
          })) === 1,
        15_000,
      );
      const replies = await prisma.message.findMany({
        where: { conversationId, senderType: 'AGENT' },
      });
      expect(replies).toHaveLength(1);
      expect(replies[0].content).toContain(msg.id);
    } finally {
      await worker.close();
    }
  });

  it('a lost lock fails the job and sends nothing', async () => {
    const runner = new ControllableRunner();
    runner.run = jest.fn(() =>
      Promise.resolve({ status: 'lock_lost' as const }),
    );
    const sender = {
      sendChunk: jest.fn().mockResolvedValue({
        outcome: 'sent',
        providerMessageId: 'wamid-test',
      }),
    };
    const worker = startWorker(buildProcessor(runner, sender));

    try {
      const msg = await storeInbound('perde o lock');
      const { jobId } = await queueService.enqueueInboundMessage({
        messageId: msg.id,
        conversationId,
        tenantId,
      });

      await waitUntil(async () => {
        const job = await inspectQueue.getJob(jobId);
        return (await job?.getState()) === 'failed';
      }, 20_000);

      // No reply persisted, nothing sent, and the conversation is flagged.
      expect(
        await prisma.message.count({
          where: { conversationId, senderType: 'AGENT' },
        }),
      ).toBe(0);
      expect(sender.sendChunk).not.toHaveBeenCalled();
      const conv = await prisma.conversation.findUnique({
        where: { id: conversationId },
      });
      expect(conv?.needsHandoff).toBe(true);
      expect(conv?.handoffReason).toBe('conversation_lock_lost');
    } finally {
      await worker.close();
    }
  });

  it('graceful close stops accepting new jobs but finishes the current one', async () => {
    const runner = new ControllableRunner();
    runner.block();
    const worker = startWorker(buildProcessor(runner), 1);

    try {
      const first = await storeInbound('em andamento');
      await queueService.enqueueInboundMessage({
        messageId: first.id,
        conversationId,
        tenantId,
      });
      await waitUntil(() => runner.calls.length === 1, 15_000);

      // Ask for shutdown while the job is mid-flight, then let it finish.
      const closing = worker.close();
      runner.open();
      await closing;

      // The in-flight job completed rather than being cut off.
      expect(runner.finished).toHaveLength(1);
      expect(
        await prisma.message.count({
          where: { conversationId, senderType: 'AGENT' },
        }),
      ).toBe(1);
    } finally {
      runner.open();
    }
  });
});

/** Poll a condition with a deadline — no arbitrary sleeps in the assertions. */
async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error('condição não satisfeita dentro do prazo');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}
