import {
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'node:crypto';
import { RedisService } from '../redis/redis.service';

const RELEASE = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

const RENEW = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
end
return 0
`;

interface ScheduleLockHandle {
  key: string;
  token: string;
  ttlMs: number;
}

@Injectable()
export class CalendarScheduleLockService {
  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  async withLock<T>(
    input: {
      tenantId: string;
      ownerId: string;
      calendarId: string;
      date: string;
    },
    work: () => Promise<T>,
  ): Promise<T> {
    const handle = await this.acquire(input);
    if (!handle) {
      throw new ServiceUnavailableException({
        code: 'CALENDAR_LOCK_UNAVAILABLE',
        message: 'A agenda está ocupada ou temporariamente indisponível.',
      });
    }

    let lost = false;
    let renewal = Promise.resolve();
    const timer = setInterval(
      () => {
        renewal = renewal.then(async () => {
          if (!lost && !(await this.renew(handle))) lost = true;
        });
      },
      Math.max(1_000, Math.floor(handle.ttlMs / 2)),
    );
    timer.unref();

    try {
      const result = await work();
      clearInterval(timer);
      await renewal;
      if (lost || !(await this.isHeld(handle))) {
        throw new ConflictException({
          code: 'CALENDAR_LOCK_LOST',
          message: 'A posse da agenda expirou durante a operação.',
        });
      }
      return result;
    } finally {
      clearInterval(timer);
      await renewal;
      await this.release(handle);
    }
  }

  private async acquire(input: {
    tenantId: string;
    ownerId: string;
    calendarId: string;
    date: string;
  }): Promise<ScheduleLockHandle | null> {
    if (!this.redis.isAvailable()) return null;
    const ttlMs = this.positive('CALENDAR_BOOKING_LOCK_TTL_MS', 30_000);
    const waitMs = this.positive('CALENDAR_BOOKING_LOCK_WAIT_MS', 8_000);
    const retryMs = this.positive('CALENDAR_BOOKING_LOCK_RETRY_MS', 100);
    const calendarHash = createHash('sha256')
      .update(input.calendarId, 'utf8')
      .digest('hex')
      .slice(0, 20);
    // The selected calendar, not the local professional id, defines the
    // external serialization domain. Two local owners pointing at the same
    // Google calendar must never receive independent locks.
    const key = `calendar-booking:${input.tenantId}:${calendarHash}:${input.date}`;
    const token = randomUUID();
    const deadline = Date.now() + waitMs;
    const client = this.redis.getClient();
    do {
      try {
        if ((await client.set(key, token, 'PX', ttlMs, 'NX')) === 'OK') {
          return { key, token, ttlMs };
        }
      } catch {
        return null;
      }
      const jitter = Math.floor(Math.random() * retryMs);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(retryMs + jitter, 500)),
      );
    } while (Date.now() < deadline);
    return null;
  }

  private async renew(handle: ScheduleLockHandle): Promise<boolean> {
    if (!this.redis.isAvailable()) return false;
    try {
      return (
        ((await this.redis
          .getClient()
          .eval(
            RENEW,
            1,
            handle.key,
            handle.token,
            String(handle.ttlMs),
          )) as number) === 1
      );
    } catch {
      return false;
    }
  }

  private async isHeld(handle: ScheduleLockHandle): Promise<boolean> {
    if (!this.redis.isAvailable()) return false;
    try {
      return (await this.redis.getClient().get(handle.key)) === handle.token;
    } catch {
      return false;
    }
  }

  private async release(handle: ScheduleLockHandle): Promise<void> {
    if (!this.redis.isAvailable()) return;
    try {
      await this.redis.getClient().eval(RELEASE, 1, handle.key, handle.token);
    } catch {
      // TTL is the recovery path. Never delete without proving ownership.
    }
  }

  private positive(name: string, fallback: number): number {
    const value = Number(this.config.get<string>(name, String(fallback)));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }
}
