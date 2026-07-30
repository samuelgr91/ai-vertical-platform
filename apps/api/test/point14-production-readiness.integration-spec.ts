/**
 * Point 14 — the operator view is proven against real PostgreSQL and Redis.
 *
 * The queue is a dedicated BullMQ namespace and no worker/external provider is
 * started. PostgreSQL contains deliberately different records for two tenants;
 * every assertion verifies that the operational API sees only tenant A.
 */
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import {
  MessageProcessingStatus,
  MessageSenderType,
  PrismaClient,
} from '../src/generated/prisma/client';
import type { HealthService } from '../src/health/health.service';
import { OperationsService } from '../src/operations/operations.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { AgentQueueService } from '../src/queue/agent-queue.service';
import {
  InboundMessageJob,
  queueConnection,
} from '../src/queue/agent-queue.constants';

const DATABASE_URL = process.env.DATABASE_URL;
const QUEUE_NAME = `point14-readiness-${randomUUID().slice(0, 8)}`;

function config(): ConfigService {
  return {
    get: (key: string, fallback?: string) => process.env[key] ?? fallback,
  } as unknown as ConfigService;
}

describe('Point 14 — operations with real PostgreSQL and Redis', () => {
  let prisma: PrismaClient;
  let queue: Queue<InboundMessageJob>;
  let service: OperationsService;
  let tenantA: string;
  let tenantB: string;
  let conversationA: string;
  let messageA: string;

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('DATABASE_URL required');
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DATABASE_URL }),
    });
    await prisma.$connect();
    queue = new Queue<InboundMessageJob>(QUEUE_NAME, {
      connection: queueConnection(config()),
    });
    await queue.waitUntilReady();
    const health = {
      readiness: jest.fn().mockResolvedValue({
        status: 'ready',
        service: 'core-api',
        timestamp: new Date().toISOString(),
        checks: {
          postgres: { status: 'ready', latencyMs: 1 },
          redis: { status: 'ready', latencyMs: 1 },
          queue: { status: 'ready', latencyMs: 1 },
          aiService: { status: 'ready', latencyMs: 1 },
        },
      }),
    } as unknown as HealthService;
    const agentQueue = {
      getQueue: () => queue,
    } as unknown as AgentQueueService;
    service = new OperationsService(
      prisma as unknown as PrismaService,
      health,
      agentQueue,
    );
  });

  afterAll(async () => {
    await queue.drain(true);
    await queue.close();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    const suffix = randomUUID().slice(0, 8);
    const [a, b] = await Promise.all([
      prisma.tenant.create({
        data: {
          name: `Point14 A ${suffix}`,
          slug: `point14-a-${suffix}`,
          vertical: 'HEALTHCARE',
        },
      }),
      prisma.tenant.create({
        data: {
          name: `Point14 B ${suffix}`,
          slug: `point14-b-${suffix}`,
          vertical: 'HEALTHCARE',
        },
      }),
    ]);
    tenantA = a.id;
    tenantB = b.id;
    const [convA, convB] = await Promise.all([
      prisma.conversation.create({
        data: {
          tenantId: tenantA,
          channel: 'WHATSAPP',
          needsHandoff: true,
          handoffReason: 'agent_processing_failed',
        },
      }),
      prisma.conversation.create({
        data: { tenantId: tenantB, channel: 'WHATSAPP' },
      }),
    ]);
    conversationA = convA.id;
    const [msgA, msgB] = await Promise.all([
      prisma.message.create({
        data: {
          conversationId: convA.id,
          senderType: MessageSenderType.CONTACT,
          content: 'conteúdo clínico que nunca pode aparecer na operação',
          correlationId: `p14-a-${suffix}`,
          traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          processingStatus: MessageProcessingStatus.COMPLETED,
          processingAttemptCount: 1,
          processingMaxAttempts: 3,
        },
      }),
      prisma.message.create({
        data: {
          conversationId: convB.id,
          senderType: MessageSenderType.CONTACT,
          content: 'outro paciente',
          correlationId: `p14-b-${suffix}`,
          traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          processingStatus: MessageProcessingStatus.FAILED,
          processingAttemptCount: 3,
          processingMaxAttempts: 3,
        },
      }),
    ]);
    messageA = msgA.id;
    await Promise.all([
      prisma.agentObservabilityEvent.create({
        data: {
          tenantId: tenantA,
          conversationId: convA.id,
          messageId: msgA.id,
          correlationId: `p14-a-${suffix}`,
          requestId: msgA.id,
          traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          eventCode: 'worker.processing.completed',
          stage: 'worker',
          outcome: 'success',
          durationMs: 125,
          attributes: { attemptNumber: 1 },
        },
      }),
      prisma.agentObservabilityEvent.create({
        data: {
          tenantId: tenantB,
          conversationId: convB.id,
          messageId: msgB.id,
          correlationId: `p14-b-${suffix}`,
          requestId: msgB.id,
          traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          eventCode: 'worker.processing.failed',
          stage: 'worker',
          outcome: 'failure',
          durationMs: 999,
          errorCode: 'OTHER_TENANT_FAILURE',
        },
      }),
    ]);
    await queue.add(
      'inbound-message',
      {
        tenantId: tenantA,
        conversationId: convA.id,
        messageId: msgA.id,
        seq: 1,
      },
      { jobId: `point14-${msgA.id}` },
    );
  });

  afterEach(async () => {
    await queue.drain(true);
    await Promise.all([
      prisma.tenant.delete({ where: { id: tenantA } }),
      prisma.tenant.delete({ where: { id: tenantB } }),
    ]);
  });

  it('aggregates its own tenant and reads the real BullMQ queue', async () => {
    const overview = await service.overview(tenantA, {
      from: new Date(Date.now() - 60_000).toISOString(),
      to: new Date(Date.now() + 60_000).toISOString(),
    });

    expect(overview.processing).toEqual({
      total: 1,
      byStatus: { COMPLETED: 1 },
    });
    expect(overview.observability).toMatchObject({
      total: 1,
      byOutcome: { success: 1 },
      successRate: 100,
      durationMs: { count: 1, average: 125, p50: 125, p95: 125 },
    });
    expect(overview.incidents).toMatchObject({
      activeHandoffs: 1,
      failedMessages: 0,
    });
    expect(overview.queue.status).toBe('available');
    expect(overview.queue.counts.waiting).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(overview)).not.toContain('outro paciente');
    expect(JSON.stringify(overview)).not.toContain('OTHER_TENANT_FAILURE');
  });

  it('returns a sanitized tenant-scoped timeline', async () => {
    const timeline = await service.events(tenantA, {
      from: new Date(Date.now() - 60_000).toISOString(),
      to: new Date(Date.now() + 60_000).toISOString(),
      page: 1,
      pageSize: 25,
    });

    expect(timeline.pagination.total).toBe(1);
    expect(timeline.data).toEqual([
      expect.objectContaining({
        conversationId: conversationA,
        messageId: messageA,
        eventCode: 'worker.processing.completed',
        outcome: 'success',
      }),
    ]);
    const serialized = JSON.stringify(timeline);
    expect(serialized).not.toContain('conteúdo clínico');
    expect(serialized).not.toContain('OTHER_TENANT_FAILURE');
  });
});
