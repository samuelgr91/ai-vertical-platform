import type { ConfigService } from '@nestjs/config';
import type { AiServiceService } from '../ai-service/ai-service.service';
import { MetricsService } from '../observability/metrics.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { AgentQueueService } from '../queue/agent-queue.service';
import type { RedisService } from '../redis/redis.service';
import { HealthService } from './health.service';

function subject(
  overrides: { redisAvailable?: boolean; aiFails?: boolean } = {},
) {
  const prisma = {
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
  } as unknown as PrismaService;
  const redis = {
    isAvailable: jest.fn().mockReturnValue(overrides.redisAvailable ?? true),
    getClient: () => ({ ping: jest.fn().mockResolvedValue('PONG') }),
  } as unknown as RedisService;
  const queue = {
    checkReadiness: jest.fn().mockResolvedValue(undefined),
  } as unknown as AgentQueueService;
  const ai = {
    checkReadiness: overrides.aiFails
      ? jest.fn().mockRejectedValue(new Error('down'))
      : jest.fn().mockResolvedValue(undefined),
  } as unknown as AiServiceService;
  const config = {
    get: (_key: string, fallback: string) => fallback,
  } as unknown as ConfigService;
  return new HealthService(
    prisma,
    redis,
    queue,
    ai,
    new MetricsService(),
    config,
  );
}

describe('HealthService readiness', () => {
  it('is ready only when every essential dependency responds', async () => {
    const result = await subject().readiness();
    expect(result.status).toBe('ready');
    expect(result.checks.postgres.status).toBe('ready');
    expect(result.checks.redis.status).toBe('ready');
    expect(result.checks.queue.status).toBe('ready');
    expect(result.checks.aiService.status).toBe('ready');
  });

  it('fails closed when Redis or AI Service is unavailable', async () => {
    const result = await subject({
      redisAvailable: false,
      aiFails: true,
    }).readiness();
    expect(result.status).toBe('not_ready');
    expect(result.checks.redis.status).toBe('unavailable');
    expect(result.checks.aiService.status).toBe('unavailable');
  });
});
