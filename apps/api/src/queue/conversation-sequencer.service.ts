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
 * The cursor advances in a `finally`, including on failure: otherwise one bad
 * job would wedge every later message of that conversation forever. The
 * consequence is that a RETRIED job may run out of order; retry policy is
 * Point 5, and this trade-off is documented there rather than silently
 * blocking the queue here.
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
  ): Promise<{ seq: number; settled: boolean }> {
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
   * Uses a max() rather than a plain SET: a retried job carrying an older
   * ticket must never move the cursor backwards and let an already-finished
   * message run again.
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
        if candidate > cursor then
          redis.call('SET', KEYS[1], candidate)
          return candidate
        end
        return cursor
      `,
      1,
      this.cursorKey(tenantId, conversationId),
      String(seq),
    );
  }
}
