import { ConfigService } from '@nestjs/config';
import { ConversationLockService } from './conversation-lock.service';
import { RedisService } from './redis.service';

/**
 * Point 3 — lock semantics against an in-memory Redis double.
 *
 * The double implements exactly the primitives the service relies on:
 * `SET key value PX ttl NX` and the two ownership-checked Lua scripts. That
 * is enough to prove the ownership rules (a foreign token can neither release
 * nor renew) deterministically; the same service is additionally exercised
 * against a REAL Redis in test/point3-concurrency.integration.spec.ts.
 */
class FakeRedis {
  store = new Map<string, { value: string; expiresAt: number }>();
  failing = false;

  private live(key: string): { value: string; expiresAt: number } | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  set(key: string, value: string, _px: 'PX', ttl: number, _nx: 'NX') {
    void _px;
    void _nx;
    if (this.failing) return Promise.reject(new Error('redis down'));
    if (this.live(key)) return Promise.resolve(null);
    this.store.set(key, { value, expiresAt: Date.now() + ttl });
    return Promise.resolve('OK');
  }

  get(key: string) {
    if (this.failing) return Promise.reject(new Error('redis down'));
    return Promise.resolve(this.live(key)?.value ?? null);
  }

  eval(script: string, _numKeys: number, key: string, token: string, ttl?: string) {
    if (this.failing) return Promise.reject(new Error('redis down'));
    const entry = this.live(key);
    if (!entry || entry.value !== token) return Promise.resolve(0);
    if (script.includes('pexpire')) {
      entry.expiresAt = Date.now() + Number(ttl);
      return Promise.resolve(1);
    }
    this.store.delete(key);
    return Promise.resolve(1);
  }

  /** Test helper: force the key to look expired. */
  expire(key: string) {
    const entry = this.store.get(key);
    if (entry) entry.expiresAt = Date.now() - 1;
  }
}

function build(opts: { available?: boolean; redis?: FakeRedis } = {}) {
  const fake = opts.redis ?? new FakeRedis();
  const redisService = {
    isAvailable: () => opts.available ?? true,
    getClient: () => fake as never,
  } as unknown as RedisService;
  const config = {
    get: (key: string, fallback: string) =>
      ({
        CONVERSATION_LOCK_TTL_MS: '1000',
        CONVERSATION_LOCK_WAIT_MS: '300',
        CONVERSATION_LOCK_RETRY_MS: '20',
      })[key] ?? fallback,
  } as unknown as ConfigService;
  return { service: new ConversationLockService(redisService, config), fake };
}

const TENANT = 'tenant-1';
const CONV = 'conv-1';

describe('ConversationLockService', () => {
  it('acquires a free lock and returns a token', async () => {
    const { service } = build();
    const handle = await service.acquire(TENANT, CONV);
    expect(handle).not.toBeNull();
    expect(handle!.token).toHaveLength(36); // uuid
    expect(handle!.key).toBe(`agent-lock:${TENANT}:${CONV}`);
  });

  it('blocks a competitor from taking the same lock', async () => {
    const { service } = build();
    const first = await service.acquire(TENANT, CONV);
    const second = await service.acquire(TENANT, CONV, { waitMs: 100 });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
  });

  it('lets different conversations run in parallel', async () => {
    const { service } = build();
    const a = await service.acquire(TENANT, 'conv-a');
    const b = await service.acquire(TENANT, 'conv-b');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
  });

  it('isolates tenants sharing a conversation id', async () => {
    const { service } = build();
    const a = await service.acquire('tenant-a', CONV);
    const b = await service.acquire('tenant-b', CONV);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a!.key).not.toBe(b!.key);
  });

  it('releases when the owner asks', async () => {
    const { service, fake } = build();
    const handle = await service.acquire(TENANT, CONV);
    expect(await service.release(handle!)).toBe(true);
    expect(fake.store.has(handle!.key)).toBe(false);
  });

  it('refuses to release with a foreign token', async () => {
    const { service, fake } = build();
    const handle = await service.acquire(TENANT, CONV);
    const impostor = { ...handle!, token: 'nao-sou-o-dono' };
    expect(await service.release(impostor)).toBe(false);
    // The real owner's lock survives untouched.
    expect(fake.store.get(handle!.key)?.value).toBe(handle!.token);
  });

  it('renews for the owner', async () => {
    const { service, fake } = build();
    const handle = await service.acquire(TENANT, CONV);
    const before = fake.store.get(handle!.key)!.expiresAt;
    await new Promise((r) => setTimeout(r, 20));
    expect(await service.renew(handle!)).toBe(true);
    expect(fake.store.get(handle!.key)!.expiresAt).toBeGreaterThan(before);
  });

  it('refuses to renew after the lock was taken over', async () => {
    const { service, fake } = build();
    const old = await service.acquire(TENANT, CONV);
    fake.expire(old!.key);
    const fresh = await service.acquire(TENANT, CONV);
    expect(fresh).not.toBeNull();

    // The superseded execution can neither renew nor drop the new holder.
    expect(await service.renew(old!)).toBe(false);
    expect(await service.release(old!)).toBe(false);
    expect(fake.store.get(fresh!.key)?.value).toBe(fresh!.token);
  });

  it('expires on its own so a crashed holder cannot wedge the conversation', async () => {
    const { service, fake } = build();
    const handle = await service.acquire(TENANT, CONV);
    fake.expire(handle!.key); // simulate TTL lapse after the process died
    const next = await service.acquire(TENANT, CONV, { waitMs: 50 });
    expect(next).not.toBeNull();
  });

  it('returns null when Redis is unavailable — never a fake lock', async () => {
    const { service } = build({ available: false });
    expect(await service.acquire(TENANT, CONV)).toBeNull();
  });

  it('returns null when the Redis call itself fails', async () => {
    const fake = new FakeRedis();
    fake.failing = true;
    const { service } = build({ redis: fake });
    expect(await service.acquire(TENANT, CONV)).toBeNull();
  });

  it('gives up after the wait budget instead of hanging', async () => {
    const { service } = build();
    await service.acquire(TENANT, CONV);
    const started = Date.now();
    const second = await service.acquire(TENANT, CONV, { waitMs: 120 });
    const elapsed = Date.now() - started;
    expect(second).toBeNull();
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(2_000);
  });

  it('isHeld recognises the owner and rejects a superseded token', async () => {
    const { service, fake } = build();
    const handle = await service.acquire(TENANT, CONV);
    expect(await service.isHeld(TENANT, CONV, handle!.token)).toBe(true);
    expect(await service.isHeld(TENANT, CONV, 'token-antigo')).toBe(false);

    fake.expire(handle!.key);
    const fresh = await service.acquire(TENANT, CONV);
    // The old execution must no longer be accepted as the owner.
    expect(await service.isHeld(TENANT, CONV, handle!.token)).toBe(false);
    expect(await service.isHeld(TENANT, CONV, fresh!.token)).toBe(true);
  });

  it('isHeld fails closed when Redis is down', async () => {
    const { service } = build({ available: false });
    expect(await service.isHeld(TENANT, CONV, 'qualquer')).toBe(false);
  });

  it('isHeld rejects an expired token even before a new owner acquires', async () => {
    const { service, fake } = build();
    const handle = await service.acquire(TENANT, CONV);
    fake.expire(handle!.key);
    expect(await service.isHeld(TENANT, CONV, handle!.token)).toBe(false);
  });

  it('withLock releases even when the body throws', async () => {
    const { service, fake } = build();
    await expect(
      service.withLock(TENANT, CONV, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(fake.store.size).toBe(0);
  });

  it('withLock reports acquired=false rather than running unlocked', async () => {
    const { service } = build();
    await service.acquire(TENANT, CONV);
    const body = jest.fn();
    const outcome = await service.withLock(TENANT, CONV, async () => {
      body();
      return 1;
    });
    expect(outcome.acquired).toBe(false);
    expect(body).not.toHaveBeenCalled();
  });

  it('withLock discards the result when ownership is lost during the body', async () => {
    const { service, fake } = build();
    const outcome = await service.withLock(TENANT, CONV, async (handle) => {
      fake.expire(handle.key);
      return 'resultado-que-nao-pode-ser-usado';
    });

    expect(outcome).toEqual({ acquired: false, reason: 'lost' });
  });
});
