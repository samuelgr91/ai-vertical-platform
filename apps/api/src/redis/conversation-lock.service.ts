import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { RedisService } from './redis.service';

/**
 * Point 3 — distributed per-conversation lock.
 *
 * One key per (tenant, conversation) so different conversations, and
 * different tenants, run fully in parallel. Ownership is a random token: only
 * the holder may renew or release, which is what stops a slow execution from
 * clobbering the lock a newer one has already taken.
 *
 * The lock coordinates; it does NOT guarantee correctness on its own. If it
 * expires mid-flight, the compare-and-set on `version` in Postgres still
 * rejects the stale writer. That is why `isHeld()` exists: the state service
 * checks the token before accepting a mutation, and Postgres checks the
 * version regardless.
 */
export interface LockHandle {
  key: string;
  token: string;
  ttlMs: number;
}

export type LockRunOutcome<T> =
  | { acquired: false; reason: 'unavailable' | 'lost' }
  | { acquired: true; result: T };

// Release only when the value is still ours — a plain DEL would happily drop
// the lock a newer execution acquired after our TTL lapsed.
const RELEASE_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

// Same ownership check before extending the deadline.
const RENEW_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

@Injectable()
export class ConversationLockService {
  private readonly logger = new Logger(ConversationLockService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  private get ttlMs(): number {
    return Number(this.config.get<string>('CONVERSATION_LOCK_TTL_MS', '30000'));
  }
  private get waitMs(): number {
    return Number(
      this.config.get<string>('CONVERSATION_LOCK_WAIT_MS', '10000'),
    );
  }
  private get retryMs(): number {
    return Number(this.config.get<string>('CONVERSATION_LOCK_RETRY_MS', '150'));
  }

  buildKey(tenantId: string, conversationId: string): string {
    return `agent-lock:${tenantId}:${conversationId}`;
  }

  /**
   * Try to take the lock, waiting up to the configured budget.
   *
   * Returns null when the budget runs out or Redis is unreachable — the
   * caller decides what to do, and must NOT proceed as if it held the lock.
   */
  async acquire(
    tenantId: string,
    conversationId: string,
    opts: { waitMs?: number; ttlMs?: number } = {},
  ): Promise<LockHandle | null> {
    if (!this.redis.isAvailable()) {
      this.logger.warn(
        `Redis indisponível ao tentar lock de ${conversationId} — sem coordenação`,
      );
      return null;
    }

    const key = this.buildKey(tenantId, conversationId);
    const token = randomUUID();
    const ttlMs = opts.ttlMs ?? this.ttlMs;
    const deadline = Date.now() + (opts.waitMs ?? this.waitMs);
    const client = this.redis.getClient();

    for (;;) {
      try {
        const res = await client.set(key, token, 'PX', ttlMs, 'NX');
        if (res === 'OK') return { key, token, ttlMs };
      } catch (err) {
        this.logger.warn(
          `Falha ao adquirir lock de ${conversationId}: ${(err as Error).message}`,
        );
        return null;
      }

      if (Date.now() >= deadline) return null;

      // Jitter so competing waiters do not synchronise into lockstep polling.
      const jitter = Math.floor(Math.random() * this.retryMs);
      const delay = Math.min(this.retryMs + jitter, Math.max(deadline - Date.now(), 1));
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  /** Extend our hold. False means we no longer own it — stop working. */
  async renew(handle: LockHandle): Promise<boolean> {
    if (!this.redis.isAvailable()) return false;
    try {
      const res = (await this.redis
        .getClient()
        .eval(RENEW_SCRIPT, 1, handle.key, handle.token, String(handle.ttlMs))) as number;
      return res === 1;
    } catch (err) {
      this.logger.warn(`Falha ao renovar lock: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * Release, but only if still ours. A failure here is survivable by design:
   * the TTL expires on its own, so a lost release can never wedge the
   * conversation permanently.
   */
  async release(handle: LockHandle): Promise<boolean> {
    if (!this.redis.isAvailable()) return false;
    try {
      const res = (await this.redis
        .getClient()
        .eval(RELEASE_SCRIPT, 1, handle.key, handle.token)) as number;
      return res === 1;
    } catch (err) {
      this.logger.warn(
        `Falha ao liberar lock (TTL cuidará disso): ${(err as Error).message}`,
      );
      return false;
    }
  }

  /**
   * Is this token the conversation's current owner?
   *
   * Used by the state service before accepting a mutation. This check is
   * deliberately fail-closed: an absent key means the lease expired, and an
   * unavailable Redis means ownership cannot be proven. CAS still protects
   * the database, but it cannot prove that a stale worker still owns the
   * conversation before a newer worker performs its first write.
   */
  async isHeld(
    tenantId: string,
    conversationId: string,
    token: string,
  ): Promise<boolean> {
    if (!this.redis.isAvailable()) return false;
    try {
      const current = await this.redis
        .getClient()
        .get(this.buildKey(tenantId, conversationId));
      return current === token;
    } catch {
      return false;
    }
  }

  /**
   * Runs `fn` under the lock, renewing at half-TTL until it settles.
   *
   * A lost renewal is part of the result, not just a log entry. The caller
   * must discard the worker's reply because it can no longer prove that the
   * whole turn ran under one lease.
   */
  async withLock<T>(
    tenantId: string,
    conversationId: string,
    fn: (handle: LockHandle) => Promise<T>,
  ): Promise<LockRunOutcome<T>> {
    const handle = await this.acquire(tenantId, conversationId);
    if (!handle) return { acquired: false, reason: 'unavailable' };

    let lost = false;
    let renewalInFlight: Promise<void> = Promise.resolve();
    const timer = setInterval(() => {
      renewalInFlight = renewalInFlight.then(async () => {
        if (lost) return;
        const ok = await this.renew(handle);
        if (ok) return;
        lost = true;
        this.logger.warn(
          `Lock de ${conversationId} perdido durante a execução — resultado será descartado`,
        );
      });
    }, Math.max(Math.floor(handle.ttlMs / 2), 1_000));

    try {
      const result = await fn(handle);
      clearInterval(timer);
      await renewalInFlight;

      // Also verify at the end. This catches a short lease that expired before
      // the first renewal tick or a Redis outage that began during `fn`.
      if (lost || !(await this.isHeld(tenantId, conversationId, handle.token))) {
        return { acquired: false, reason: 'lost' };
      }
      return { acquired: true, result };
    } finally {
      clearInterval(timer);
      await renewalInFlight;
      await this.release(handle);
    }
  }
}
