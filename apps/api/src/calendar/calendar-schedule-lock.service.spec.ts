import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { CalendarScheduleLockService } from './calendar-schedule-lock.service';

type Handle = { key: string; token: string; ttlMs: number };

function setup() {
  const values = new Map<string, string>();
  const client = {
    set: jest.fn(async (key: string, value: string) => {
      if (values.has(key)) return null;
      values.set(key, value);
      return 'OK';
    }),
    get: jest.fn(async (key: string) => values.get(key) ?? null),
    eval: jest.fn(
      async (_script: string, _keys: number, key: string, token: string) => {
        if (values.get(key) !== token) return 0;
        if (_script.includes('pexpire')) return 1;
        values.delete(key);
        return 1;
      },
    ),
  };
  const redis = {
    isAvailable: jest.fn().mockReturnValue(true),
    getClient: jest.fn().mockReturnValue(client),
  };
  const config = {
    get: jest.fn((name: string, fallback: string) => {
      const values: Record<string, string> = {
        CALENDAR_BOOKING_LOCK_TTL_MS: '30000',
        CALENDAR_BOOKING_LOCK_WAIT_MS: '1',
        CALENDAR_BOOKING_LOCK_RETRY_MS: '1',
      };
      return values[name] ?? fallback;
    }),
  };
  return {
    values,
    client,
    redis,
    service: new CalendarScheduleLockService(redis as never, config as never),
  };
}

const input = {
  tenantId: 'tenant-a',
  ownerId: 'professional-a',
  calendarId: 'shared-google-calendar',
  date: '2026-08-10',
};

describe('CalendarScheduleLockService', () => {
  it('fails closed when Redis is unavailable', async () => {
    const { redis, service } = setup();
    redis.isAvailable.mockReturnValue(false);
    const work = jest.fn();
    await expect(service.withLock(input, work)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(work).not.toHaveBeenCalled();
  });

  it('uses the selected Google calendar as the lock domain across local owners', async () => {
    const { service } = setup();
    const first = (await (service as any).acquire(input)) as Handle;
    await (service as any).release(first);
    const second = (await (service as any).acquire({
      ...input,
      ownerId: 'professional-b',
    })) as Handle;
    expect(second.key).toBe(first.key);
  });

  it('discards a completed result when ownership was lost', async () => {
    const { values, service } = setup();
    await expect(
      service.withLock(input, async () => {
        const key = [...values.keys()][0];
        values.set(key, 'new-worker-token');
        return 'unsafe-success';
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect([...values.values()]).toContain('new-worker-token');
  });

  it('never releases a lock owned by another worker', async () => {
    const { values, service } = setup();
    const handle = (await (service as any).acquire(input)) as Handle;
    values.set(handle.key, 'replacement-token');
    await (service as any).release(handle);
    expect(values.get(handle.key)).toBe('replacement-token');
  });
});
