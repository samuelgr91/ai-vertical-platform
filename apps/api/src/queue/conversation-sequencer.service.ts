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
 * HOW. Two Redis keys per conversation:
 *
 *   agent-seq:<tenant>:<conv>     ticket dispenser, INCR at enqueue time
 *   agent-cursor:<tenant>:<conv>  last ticket that finished processing
 *
 * The webhook takes a ticket while it still holds the HTTP request, so the
 * order of tickets matches the order Meta's deliveries were accepted. A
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

  private ticketKey(tenantId: string, conversationId: string): string {
    return `agent-seq:${tenantId}:${conversationId}`;
  }

  private cursorKey(tenantId: string, conversationId: string): string {
    return `agent-cursor:${tenantId}:${conversationId}`;
  }

  /**
   * Reserve this message's place in line. Called from the HTTP request, so
   * the sequence reflects acceptance order. INCR is atomic, so two
   * simultaneous deliveries still get distinct, ordered tickets.
   */
  async takeTicket(tenantId: string, conversationId: string): Promise<number> {
    return this.redis.getClient().incr(this.ticketKey(tenantId, conversationId));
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
    const key = this.cursorKey(tenantId, conversationId);
    const client = this.redis.getClient();
    const raw = await client.get(key);
    const cursor = raw ? Number(raw) : 0;
    if (seq > cursor) await client.set(key, String(seq));
  }
}
