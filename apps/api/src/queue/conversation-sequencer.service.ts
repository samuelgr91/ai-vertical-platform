import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

/**
 * Point 4 — deterministic FIFO ordering per conversation.
 *
 * WHY THIS EXISTS. BullMQ hands jobs to free workers as they become
 * available; with concurrency > 1 or several worker replicas, job B of a
 * conversation can start before job A finishes, and can even start first.
 * The Point 3 conversation lock prevents OVERLAP, but a lock says nothing
 * about ORDER — whoever grabs it first wins, which is exactly the "usually
 * the first job starts first" assumption the spec forbids relying on.
 * Per-group ordering in BullMQ is a Pro (commercial) feature, and a global
 * concurrency of 1 would serialise unrelated conversations, so ordering is
 * enforced here instead.
 *
 * HOW. Two conversation keys plus one idempotent ticket per Message:
 *
 *   agent-seq:<tenant>:<conv>     ticket dispenser, INCR at enqueue time
 *   agent-cursor:<tenant>:<conv>  last ticket that finished processing
 *   agent-ticket:<tenant>:<conv>:<message>  stable Message → ticket mapping
 *
 * The webhook takes an idempotent ticket while it still holds the HTTP
 * request, so the order of tickets matches the order deliveries were
 * accepted without creating a gap on redelivery. A
 * worker holding ticket N waits until the cursor reads N-1 before doing any
 * work. Tickets are per conversation, so different conversations — and
 * different tenants — never wait on each other.
 *
 * Point 5 keeps the cursor fixed across transient failures and advances only
 * after success or terminal fallback. BullMQ retries therefore retain their
 * original place and later messages cannot overtake them.
 */
@Injectable()
export class ConversationSequencerService {
  private readonly logger = new Logger(ConversationSequencerService.name);

  constructor(private readonly redis: RedisService) {}

  private sequenceKey(tenantId: string, conversationId: string): string {
    return `agent-seq:${tenantId}:${conversationId}`;
  }

  private ticketKey(
    tenantId: string,
    conversationId: string,
    messageId: string,
  ): string {
    return `agent-ticket:${tenantId}:${conversationId}:${messageId}`;
  }

  private cursorKey(tenantId: string, conversationId: string): string {
    return `agent-cursor:${tenantId}:${conversationId}`;
  }

  private settledKey(tenantId: string, conversationId: string): string {
    return `agent-settled:${tenantId}:${conversationId}`;
  }

  private reprocessTicketKey(
    tenantId: string,
    conversationId: string,
    messageId: string,
    generation: number,
  ): string {
    return `agent-reprocess-ticket:${tenantId}:${conversationId}:${messageId}:${generation}`;
  }

  /**
   * Reserve this message's place in line.
   *
   * The reservation is idempotent by Message.id. If the process fails after
   * persisting the Message but before BullMQ confirms the enqueue, Meta's
   * redelivery reuses the original position instead of leaving a gap.
   */
  async takeTicket(
    tenantId: string,
    conversationId: string,
    messageId: string,
    reprocessGeneration = 0,
  ): Promise<{ seq: number; settled: boolean }> {
    if (reprocessGeneration > 0) {
      const result = (await this.redis.getClient().eval(
        `
          local ticket = redis.call('GET', KEYS[4])
          if not ticket then
            ticket = redis.call('INCR', KEYS[2])
            redis.call('SET', KEYS[4], ticket)
          end
          redis.call('SET', KEYS[1], ticket)
          local cursor = tonumber(redis.call('GET', KEYS[3]) or '0')
          return { tonumber(ticket), cursor }
        `,
        4,
        this.ticketKey(tenantId, conversationId, messageId),
        this.sequenceKey(tenantId, conversationId),
        this.cursorKey(tenantId, conversationId),
        this.reprocessTicketKey(
          tenantId,
          conversationId,
          messageId,
          reprocessGeneration,
        ),
      )) as [number, number];
      return {
        seq: Number(result[0]),
        settled: Number(result[1]) >= Number(result[0]),
      };
    }

    const result = (await this.redis.getClient().eval(
      `
        local ticket = redis.call('GET', KEYS[1])
        if not ticket then
          ticket = redis.call('INCR', KEYS[2])
          redis.call('SET', KEYS[1], ticket)
        end
        local cursor = tonumber(redis.call('GET', KEYS[3]) or '0')
        return { tonumber(ticket), cursor }
      `,
      3,
      this.ticketKey(tenantId, conversationId, messageId),
      this.sequenceKey(tenantId, conversationId),
      this.cursorKey(tenantId, conversationId),
    )) as [number, number];

    const seq = Number(result[0]);
    return { seq, settled: Number(result[1]) >= seq };
  }

  /**
   * Block until every earlier ticket of this conversation has finished.
   *
   * Returns false when the wait budget runs out — the caller must then fail
   * the job rather than process it out of order.
   */
  async waitForTurn(
    tenantId: string,
    conversationId: string,
    seq: number,
    opts: { timeoutMs?: number; pollMs?: number } = {},
  ): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const pollMs = opts.pollMs ?? 25;
    const deadline = Date.now() + timeoutMs;
    const key = this.cursorKey(tenantId, conversationId);
    const client = this.redis.getClient();

    for (;;) {
      const raw = await client.get(key);
      const cursor = raw ? Number(raw) : 0;

      // Our turn: everything before us is done.
      if (cursor >= seq - 1) return true;

      if (Date.now() >= deadline) {
        this.logger.warn(
          `Conversa ${conversationId}: ticket ${seq} desistiu de esperar (cursor=${cursor})`,
        );
        return false;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /** Resolve persisted ordering tickets in one Redis round-trip. */
  async getTickets(
    tenantId: string,
    conversationId: string,
    messageIds: string[],
  ): Promise<(number | null)[]> {
    if (messageIds.length === 0) return [];
    const values = await this.redis
      .getClient()
      .mget(
        ...messageIds.map((messageId) =>
          this.ticketKey(tenantId, conversationId, messageId),
        ),
      );
    return values.map((value) => (value === null ? null : Number(value)));
  }

  /**
   * Mark this ticket as settled so the next one may start.
   *
   * A terminal job can be settled before its turn (for example, after
   * exhausting retries while an older job still owns the head of the line).
   * Such tickets are recorded in a set, but the cursor advances only through
   * a contiguous settled prefix. This prevents ticket 3 from releasing ticket
   * 4 while ticket 2 is still unfinished, and also lets ticket 1 cascade over
   * tickets 2/3 that had already reached a terminal outcome.
   */
  async complete(
    tenantId: string,
    conversationId: string,
    seq: number,
  ): Promise<void> {
    await this.redis.getClient().eval(
      `
        local cursor = tonumber(redis.call('GET', KEYS[1]) or '0')
        local candidate = tonumber(ARGV[1])
        if candidate <= cursor then
          return cursor
        end

        redis.call('SADD', KEYS[2], tostring(candidate))
        local next = cursor + 1
        while redis.call('SISMEMBER', KEYS[2], tostring(next)) == 1 do
          redis.call('SREM', KEYS[2], tostring(next))
          cursor = next
          next = cursor + 1
        end

        redis.call('SET', KEYS[1], cursor)
        if redis.call('SCARD', KEYS[2]) == 0 then
          redis.call('DEL', KEYS[2])
        end
        return cursor
      `,
      2,
      this.cursorKey(tenantId, conversationId),
      this.settledKey(tenantId, conversationId),
      String(seq),
    );
  }
}
