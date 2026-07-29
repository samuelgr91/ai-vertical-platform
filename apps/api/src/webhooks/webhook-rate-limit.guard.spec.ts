import type { ConfigService } from '@nestjs/config';
import type { ExecutionContext } from '@nestjs/common';
import type Redis from 'ioredis';
import type { RedisService } from '../redis/redis.service';
import { WebhookRateLimitGuard } from './webhook-rate-limit.guard';

function requestContext(): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        params: { tenantSlug: 'tenant-a' },
        ip: '127.0.0.1',
        socket: {},
      }),
    }),
  } as unknown as ExecutionContext;
}

function config(): ConfigService {
  return {
    get: jest.fn((key: string, fallback?: string) => {
      if (key === 'WEBHOOK_RATE_LIMIT_MAX') return '2';
      if (key === 'WEBHOOK_RATE_LIMIT_WINDOW_MS') return '60000';
      return fallback;
    }),
  } as unknown as ConfigService;
}

describe('WebhookRateLimitGuard', () => {
  it('allows up to the configured limit and then returns 429', async () => {
    const evalMock = jest
      .fn()
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(3);
    const redis = {
      isAvailable: () => true,
      getClient: () => ({ eval: evalMock }) as unknown as Redis,
    } as unknown as RedisService;
    const guard = new WebhookRateLimitGuard(redis, config());

    await expect(guard.canActivate(requestContext())).resolves.toBe(true);
    await expect(guard.canActivate(requestContext())).resolves.toBe(true);
    await expect(guard.canActivate(requestContext())).rejects.toMatchObject({
      status: 429,
    });
  });

  it('fails closed when Redis is unavailable or errors', async () => {
    const unavailable = {
      isAvailable: () => false,
    } as unknown as RedisService;
    await expect(
      new WebhookRateLimitGuard(unavailable, config()).canActivate(
        requestContext(),
      ),
    ).rejects.toMatchObject({ status: 503 });

    const failing = {
      isAvailable: () => true,
      getClient: () =>
        ({
          eval: jest.fn().mockRejectedValue(new Error('redis unavailable')),
        }) as unknown as Redis,
    } as unknown as RedisService;
    await expect(
      new WebhookRateLimitGuard(failing, config()).canActivate(
        requestContext(),
      ),
    ).rejects.toMatchObject({ status: 503 });
  });
});
