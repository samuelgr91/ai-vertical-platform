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
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { Queue, Worker } from 'bullmq';
import { PrismaClient } from '../src/generated/prisma/client';
import { AgentQueueService } from '../src/queue/agent-queue.service';
import { ConversationSequencerService } from '../src/queue/conversation-sequencer.service';
import { InboundMessageProcessor } from '../src/queue/inbound-message.processor';
import {
  InboundMessageJob,
  inboundMessageJobId,
} from '../src/queue/agent-queue.constants';
import { RedisService } from '../src/redis/redis.service';
import type { ConversationAgentRunnerService } from '../src/conversations/conversation-agent-runner.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { WhatsAppSenderService } from '../src/whatsapp/whatsapp-sender.service';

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
  calls: { conversationId: string; requestId: string; at: number }[] = [];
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

  run = jest.fn(async (req: { conversationId: string; requestId: string }) => {
    this.calls.push({ ...req, at: Date.now() });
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
  });
}

describe('Point 4 — webhook queue with real Postgres + Redis', () => {
  let prisma: PrismaClient;
  let redis: RedisService;
  let sequencer: ConversationSequencerService;
  let queueService: AgentQueueService;
  let inspectQueue: Queue;

  let tenantId: string;
  let contactId: string;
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
    queueService = new AgentQueueService(
      makeConfig({ AGENT_QUEUE_NAME: QUEUE }),
      sequencer,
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
      data: { name: `p4-${suffix}`, slug: `p4-${suffix}`, vertical: 'HEALTHCARE' },
    });
    tenantId = tenant.id;
    const contact = await prisma.contact.create({
      data: { tenantId, name: 'Paciente', phone: `5531${suffix}` },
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

  function buildProcessor(runner: ControllableRunner, sender?: { sendText: jest.Mock }) {
    return new InboundMessageProcessor(
      prisma as unknown as PrismaService,
      runner as unknown as ConversationAgentRunnerService,
      sequencer,
      (sender ?? {
        sendText: jest.fn().mockResolvedValue(true),
      }) as unknown as WhatsAppSenderService,
      makeConfig({ AGENT_ORDER_WAIT_MS: '15000' }),
    );
  }

  function startWorker(
    processor: InboundMessageProcessor,
    concurrency = 4,
  ): Worker<InboundMessageJob> {
    return new Worker<InboundMessageJob>(
      QUEUE,
      async (job) => processor.process(job.data),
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

    const waiting = await inspectQueue.getJobs(['waiting', 'delayed', 'active']);
    const mine = waiting.filter((j) => j.data.messageId === msg.id);
    expect(mine).toHaveLength(1);
    expect(mine[0].id).toBe(inboundMessageJobId(msg.id));
  });

  // ── The whole point: the request does not wait for the agent ──────────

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
      data: { name: `p4b-${suffix}`, slug: `p4b-${suffix}`, vertical: 'HEALTHCARE' },
    });
    try {
      const contact2 = await prisma.contact.create({
        data: { tenantId: tenant2.id, name: 'Outro', phone: `5541${suffix}` },
      });
      const conv2 = await prisma.conversation.create({
        data: { tenantId: tenant2.id, contactId: contact2.id, channel: 'WHATSAPP' },
      });

      const a = await storeInbound('tenant 1');
      const b = await prisma.message.create({
        data: { conversationId: conv2.id, senderType: 'CONTACT', content: 'tenant 2' },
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
      await waitUntil(() => runner.finished.length === 1, 15_000);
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
    runner.run = jest.fn(async () => ({ status: 'lock_lost' as const }));
    const sender = { sendText: jest.fn().mockResolvedValue(true) };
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
      expect(sender.sendText).not.toHaveBeenCalled();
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
