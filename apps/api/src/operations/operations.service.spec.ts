import { BadRequestException } from '@nestjs/common';
import type { HealthService } from '../health/health.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { AgentQueueService } from '../queue/agent-queue.service';
import { OperationsService } from './operations.service';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';

function subject(options: { queueUnavailable?: boolean } = {}) {
  const prisma = {
    message: {
      groupBy: jest.fn().mockResolvedValue([
        { processingStatus: 'COMPLETED', _count: { _all: 8 } },
        { processingStatus: 'FAILED', _count: { _all: 2 } },
      ]),
    },
    outboundMessageDelivery: {
      groupBy: jest.fn().mockResolvedValue([
        { status: 'SENT', _count: { _all: 7 } },
        { status: 'AMBIGUOUS', _count: { _all: 1 } },
      ]),
      count: jest.fn().mockResolvedValue(1),
    },
    calendarOutboxCommand: {
      groupBy: jest
        .fn()
        .mockResolvedValue([{ status: 'COMPLETED', _count: { _all: 4 } }]),
    },
    eventReschedule: {
      groupBy: jest
        .fn()
        .mockResolvedValue([{ status: 'CONFIRMED', _count: { _all: 3 } }]),
      count: jest.fn().mockResolvedValue(0),
    },
    agentObservabilityEvent: {
      groupBy: jest.fn().mockResolvedValue([
        { outcome: 'success', _count: { _all: 9 } },
        { outcome: 'failure', _count: { _all: 1 } },
      ]),
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'event-1',
          conversationId: null,
          messageId: null,
          correlationId: 'corr-1',
          requestId: null,
          jobId: null,
          traceId: 'trace-1',
          eventCode: 'queue.enqueue.completed',
          stage: 'queue',
          outcome: 'success',
          errorCode: null,
          vertical: 'HEALTHCARE',
          durationMs: 25,
          attributes: { attempt: 1 },
          createdAt: new Date('2026-07-30T12:00:00.000Z'),
        },
      ]),
    },
    conversation: {
      count: jest.fn().mockResolvedValue(2),
    },
    calendarSyncConflict: {
      count: jest.fn().mockResolvedValue(1),
    },
    googleCalendarConnection: {
      findMany: jest.fn().mockResolvedValue([
        {
          status: 'ACTIVE',
          lastSyncedAt: new Date(),
          watchExpiresAt: new Date(Date.now() + 60_000),
        },
      ]),
    },
    calendarMutationAttempt: {
      groupBy: jest
        .fn()
        .mockResolvedValue([{ status: 'COMMITTED', _count: { _all: 3 } }]),
      count: jest.fn().mockResolvedValue(0),
    },
    calendarPatientNotice: {
      groupBy: jest
        .fn()
        .mockResolvedValue([
          { type: 'MANUAL_RESCHEDULE', _count: { _all: 1 } },
        ]),
    },
    googleCalendarRemoteEvent: {
      count: jest.fn().mockResolvedValue(2),
    },
    $queryRaw: jest
      .fn()
      .mockResolvedValue([
        { total: 10n, average: 120.2, p50: 90.4, p95: 350.8 },
      ]),
  } as unknown as PrismaService;
  const readiness = {
    status: 'ready',
    service: 'core-api',
    timestamp: '2026-07-30T12:00:00.000Z',
    checks: {
      postgres: { status: 'ready', latencyMs: 1 },
      redis: { status: 'ready', latencyMs: 1 },
      queue: { status: 'ready', latencyMs: 1 },
      aiService: { status: 'ready', latencyMs: 1 },
    },
  } as const;
  const health = {
    readiness: jest.fn().mockResolvedValue(readiness),
  } as unknown as HealthService;
  const queue = {
    name: 'agent-inbound',
    getJobCounts: jest.fn().mockResolvedValue({
      waiting: 2,
      active: 1,
      delayed: 0,
      failed: 1,
      completed: 20,
      prioritized: 0,
    }),
  };
  const agentQueue = {
    getQueue: options.queueUnavailable
      ? jest.fn(() => {
          throw new Error('redis down');
        })
      : jest.fn(() => queue),
  } as unknown as AgentQueueService;

  return {
    service: new OperationsService(prisma, health, agentQueue),
    prisma: prisma as unknown as {
      message: { groupBy: jest.Mock };
      outboundMessageDelivery: {
        groupBy: jest.Mock;
        count: jest.Mock;
      };
      agentObservabilityEvent: {
        count: jest.Mock;
        findMany: jest.Mock;
      };
    },
  };
}

describe('OperationsService', () => {
  it('returns real tenant-scoped operational aggregates without clinical text', async () => {
    const { service, prisma } = subject();
    const result = await service.overview(TENANT_ID, {
      from: '2026-07-29T00:00:00.000Z',
      to: '2026-07-30T00:00:00.000Z',
    });

    expect(result.queue).toMatchObject({
      status: 'available',
      name: 'agent-inbound',
      counts: { waiting: 2, active: 1 },
    });
    expect(result.processing).toEqual({
      total: 10,
      byStatus: { COMPLETED: 8, FAILED: 2 },
    });
    expect(result.observability).toMatchObject({
      total: 10,
      successRate: 90,
      durationMs: { count: 10, average: 120, p50: 90, p95: 351 },
    });
    expect(result.incidents).toMatchObject({
      activeHandoffs: 2,
      failedMessages: 2,
      ambiguousDeliveries: 1,
      calendarConflicts: 1,
      staleGoogleConnections: 0,
      pendingCalendarCompensations: 0,
    });
    expect(result.calendar.googleAuthority).toMatchObject({
      targetLatencyMs: 30_000,
      fallbackPollMs: 60_000,
      connections: {
        total: 1,
        byStatus: { ACTIVE: 1 },
        stale: 0,
        activeWatchChannels: 1,
      },
      externalBusyBlocks: 2,
      mutations: { total: 3, byStatus: { COMMITTED: 3 } },
      patientNotices: {
        total: 1,
        byType: { MANUAL_RESCHEDULE: 1 },
      },
    });
    expect(prisma.message.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          conversation: { tenantId: TENANT_ID },
        }),
      }),
    );
    expect(prisma.outboundMessageDelivery.count).toHaveBeenCalledWith({
      where: {
        status: 'AMBIGUOUS',
        message: { conversation: { tenantId: TENANT_ID } },
      },
    });
    expect(JSON.stringify(result)).not.toContain('content');
  });

  it('reports queue unavailability without fabricating healthy counts', async () => {
    const { service } = subject({ queueUnavailable: true });
    const result = await service.overview(TENANT_ID, {});

    expect(result.queue).toEqual({
      status: 'unavailable',
      name: null,
      counts: {
        waiting: 0,
        active: 0,
        delayed: 0,
        failed: 0,
        completed: 0,
        prioritized: 0,
      },
    });
  });

  it('rejects inverted and oversized analytics ranges', async () => {
    const { service } = subject();

    await expect(
      service.overview(TENANT_ID, {
        from: '2026-07-31T00:00:00.000Z',
        to: '2026-07-30T00:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.overview(TENANT_ID, {
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-07-30T00:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('paginates the sanitized timeline and always scopes it by tenant', async () => {
    const { service, prisma } = subject();
    const result = await service.events(TENANT_ID, {
      from: '2026-07-29T00:00:00.000Z',
      to: '2026-07-30T23:59:59.000Z',
      stage: 'queue',
      outcome: 'success',
      correlationId: 'corr-1',
      page: 2,
      pageSize: 10,
    });

    expect(result.pagination).toEqual({
      page: 2,
      pageSize: 10,
      total: 1,
      totalPages: 1,
    });
    expect(result.data[0].createdAt).toBe('2026-07-30T12:00:00.000Z');
    expect(prisma.agentObservabilityEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: TENANT_ID,
          stage: 'queue',
          outcome: 'success',
          correlationId: 'corr-1',
        }),
        skip: 10,
        take: 10,
        select: expect.not.objectContaining({
          content: expect.anything(),
        }),
      }),
    );
  });
});
