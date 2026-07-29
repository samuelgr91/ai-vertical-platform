import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { RedisService } from '../redis/redis.service';

const RATE_LIMIT_SCRIPT = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
return current
`;

/**
 * A small fixed-window abuse control around the public provider endpoint.
 * It reuses the application's singleton Redis connection and fails closed:
 * an unauthenticated public ingress must not bypass controls during an outage.
 */
@Injectable()
export class WebhookRateLimitGuard implements CanActivate {
  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const tenantSlug = String(request.params?.tenantSlug ?? '');
    const source = request.ip || request.socket?.remoteAddress || 'unknown';
    const keySuffix = createHash('sha256')
      .update(`${tenantSlug}\0${source}`)
      .digest('hex');
    const key = `webhook-rate:${keySuffix}`;
    const limit = Number(
      this.config.get<string>('WEBHOOK_RATE_LIMIT_MAX', '120'),
    );
    const windowMs = Number(
      this.config.get<string>('WEBHOOK_RATE_LIMIT_WINDOW_MS', '60000'),
    );

    if (!this.redis.isAvailable()) {
      throw this.unavailable();
    }

    let count: number;
    try {
      count = Number(
        await this.redis
          .getClient()
          .eval(RATE_LIMIT_SCRIPT, 1, key, String(windowMs)),
      );
    } catch {
      throw this.unavailable();
    }

    if (!Number.isFinite(count)) {
      throw this.unavailable();
    }
    if (count > limit) {
      throw new HttpException(
        {
          code: 'WEBHOOK_RATE_LIMITED',
          message: 'Limite temporário de webhooks excedido.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }

  private unavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({
      code: 'WEBHOOK_SECURITY_UNAVAILABLE',
      message: 'Controle de entrada temporariamente indisponível.',
    });
  }
}
