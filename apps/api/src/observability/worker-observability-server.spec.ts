import type { ConfigService } from '@nestjs/config';
import type { Worker } from 'bullmq';
import type { PrismaService } from '../prisma/prisma.service';
import type { RedisService } from '../redis/redis.service';
import { MetricsService } from './metrics.service';
import { workerReady } from './worker-observability-server';

function config(timeoutMs = '2000'): ConfigService {
  return {
    get: (_key: string, fallback: string) => timeoutMs || fallback,
  } as unknown as ConfigService;
}

function readyOptions(overrides: { prisma?: PrismaService } = {}) {
  return {
    config: config(),
    metrics: new MetricsService(),
    prisma:
      overrides.prisma ??
      ({
        $queryRawUnsafe: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
      } as unknown as PrismaService),
    redis: {
      isAvailable: jest.fn().mockReturnValue(true),
      getClient: () => ({ ping: jest.fn().mockResolvedValue('PONG') }),
    } as unknown as RedisService,
    worker: {
      isRunning: jest.fn().mockReturnValue(true),
    } as unknown as Pick<Worker, 'isRunning'>,
    isShuttingDown: () => false,
  };
}

describe('worker observability readiness', () => {
  it('reports ready only after PostgreSQL, Redis and the worker respond', async () => {
    const result = await workerReady(readyOptions());

    expect(result.status).toBe('ready');
    expect(result.checks).toEqual({
      postgres: { status: 'ready' },
      redis: { status: 'ready' },
      worker: { status: 'ready' },
    });
  });

  it('fails closed when an essential probe exceeds the configured timeout', async () => {
    jest.useFakeTimers();
    try {
      const never = new Promise<never>(() => undefined);
      const options = readyOptions({
        prisma: {
          $queryRawUnsafe: jest.fn().mockReturnValue(never),
        } as unknown as PrismaService,
      });
      options.config = config('10');

      const pending = workerReady(options);
      await jest.advanceTimersByTimeAsync(11);

      await expect(pending).resolves.toMatchObject({
        status: 'not_ready',
        checks: { postgres: { status: 'unavailable' } },
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
