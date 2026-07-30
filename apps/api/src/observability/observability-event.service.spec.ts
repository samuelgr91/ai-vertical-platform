import type { PrismaService } from '../prisma/prisma.service';
import { MetricsService } from './metrics.service';
import { ObservabilityContextService } from './observability-context.service';
import { ObservabilityEventService } from './observability-event.service';

describe('ObservabilityEventService', () => {
  it('persists a sanitized timeline entry with the active correlation', async () => {
    let createArgument: unknown;
    const create = jest.fn((input: unknown): Promise<{ id: string }> => {
      createArgument = input;
      return Promise.resolve({ id: 'event-1' });
    });
    const prisma = {
      agentObservabilityEvent: {
        create,
        deleteMany: jest.fn(),
      },
    } as unknown as PrismaService;
    const context = new ObservabilityContextService();
    const service = new ObservabilityEventService(
      prisma,
      context,
      new MetricsService(),
    );
    const active = context.createRoot('agent-worker', {
      correlationId: 'correlation-audit',
      requestId: 'request-audit-1',
    });

    await context.run(active, async () => {
      context.enrich({
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        jobId: 'job-1',
        vertical: 'HEALTHCARE',
      });
      await service.record({
        eventCode: 'worker.attempt.completed',
        stage: 'worker',
        outcome: 'success',
        attributes: {
          attempt: 1,
          content: 'não deve persistir',
          apiToken: 'não deve persistir',
        },
      });
    });

    expect(createArgument).toEqual({
      data: {
        tenantId: 'tenant-1',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        correlationId: 'correlation-audit',
        requestId: 'request-audit-1',
        jobId: 'job-1',
        traceId: active.traceId,
        eventCode: 'worker.attempt.completed',
        stage: 'worker',
        outcome: 'success',
        errorCode: null,
        vertical: 'HEALTHCARE',
        durationMs: null,
        attributes: { attempt: 1 },
      },
      select: { id: true },
    });
    expect(JSON.stringify(create.mock.calls[0])).not.toContain('não deve');
  });

  it('prunes only events older than the configured horizon', async () => {
    let deleteArgument: unknown;
    const deleteMany = jest.fn((input: unknown): Promise<{ count: number }> => {
      deleteArgument = input;
      return Promise.resolve({ count: 4 });
    });
    const prisma = {
      agentObservabilityEvent: {
        create: jest.fn(),
        deleteMany,
      },
    } as unknown as PrismaService;
    const service = new ObservabilityEventService(
      prisma,
      new ObservabilityContextService(),
      new MetricsService(),
    );

    await expect(service.pruneOlderThan(30)).resolves.toBe(4);
    const argument = deleteArgument;
    expect(argument).toBeDefined();
    if (!argument || typeof argument !== 'object') {
      throw new Error('deleteMany call not captured');
    }
    const where: unknown = Reflect.get(argument, 'where');
    if (!where || typeof where !== 'object') {
      throw new Error('deleteMany where missing');
    }
    const createdAt: unknown = Reflect.get(where, 'createdAt');
    if (!createdAt || typeof createdAt !== 'object') {
      throw new Error('deleteMany createdAt missing');
    }
    expect(Reflect.get(createdAt, 'lt')).toBeInstanceOf(Date);
  });
});
