import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import { AgentQueueService } from './agent-queue.service';
import { ConversationSequencerService } from './conversation-sequencer.service';
import { inboundMessageJobId } from './agent-queue.constants';
import { RedisService } from '../redis/redis.service';

/** In-memory stand-in for the Redis counters the sequencer uses. */
class FakeRedis {
  store = new Map<string, string>();
  failing = false;

  incr(key: string): Promise<number> {
    if (this.failing) return Promise.reject(new Error('redis down'));
    const next = Number(this.store.get(key) ?? '0') + 1;
    this.store.set(key, String(next));
    return Promise.resolve(next);
  }
  get(key: string): Promise<string | null> {
    if (this.failing) return Promise.reject(new Error('redis down'));
    return Promise.resolve(this.store.get(key) ?? null);
  }
  set(key: string, value: string): Promise<'OK'> {
    this.store.set(key, value);
    return Promise.resolve('OK');
  }
}

function makeRedisService(fake: FakeRedis): RedisService {
  return {
    isAvailable: () => !fake.failing,
    getClient: () => fake as never,
  } as unknown as RedisService;
}

const config = {
  get: (key: string, fallback?: string) =>
    ({ REDIS_HOST: 'localhost', REDIS_PORT: '6379' })[key] ?? fallback,
} as unknown as ConfigService;

describe('ConversationSequencerService — per-conversation ordering', () => {
  it('hands out strictly increasing tickets per conversation', async () => {
    const seq = new ConversationSequencerService(makeRedisService(new FakeRedis()));
    expect(await seq.takeTicket('t1', 'c1')).toBe(1);
    expect(await seq.takeTicket('t1', 'c1')).toBe(2);
    expect(await seq.takeTicket('t1', 'c1')).toBe(3);
  });

  it('keeps ticket sequences independent per conversation and per tenant', async () => {
    const seq = new ConversationSequencerService(makeRedisService(new FakeRedis()));
    expect(await seq.takeTicket('t1', 'c1')).toBe(1);
    expect(await seq.takeTicket('t1', 'c2')).toBe(1); // other conversation
    expect(await seq.takeTicket('t2', 'c1')).toBe(1); // other tenant
    expect(await seq.takeTicket('t1', 'c1')).toBe(2);
  });

  it('lets the first ticket start immediately', async () => {
    const seq = new ConversationSequencerService(makeRedisService(new FakeRedis()));
    await expect(seq.waitForTurn('t1', 'c1', 1, { timeoutMs: 50 })).resolves.toBe(
      true,
    );
  });

  it('blocks ticket 2 until ticket 1 completes', async () => {
    const seq = new ConversationSequencerService(makeRedisService(new FakeRedis()));

    let secondStarted = false;
    const second = seq
      .waitForTurn('t1', 'c1', 2, { timeoutMs: 2_000, pollMs: 5 })
      .then((ok) => {
        secondStarted = ok;
        return ok;
      });

    // Give it room to (wrongly) proceed.
    await new Promise((r) => setTimeout(r, 60));
    expect(secondStarted).toBe(false);

    await seq.complete('t1', 'c1', 1);
    await expect(second).resolves.toBe(true);
  });

  it('gives up rather than running out of order', async () => {
    const seq = new ConversationSequencerService(makeRedisService(new FakeRedis()));
    await expect(
      seq.waitForTurn('t1', 'c1', 5, { timeoutMs: 60, pollMs: 5 }),
    ).resolves.toBe(false);
  });

  it('never moves the cursor backwards (a retried older ticket cannot rewind)', async () => {
    const fake = new FakeRedis();
    const seq = new ConversationSequencerService(makeRedisService(fake));
    await seq.complete('t1', 'c1', 5);
    await seq.complete('t1', 'c1', 3); // stale retry
    expect(fake.store.get('agent-cursor:t1:c1')).toBe('5');
  });
});

describe('AgentQueueService — producer', () => {
  function build(fake = new FakeRedis()) {
    const sequencer = new ConversationSequencerService(makeRedisService(fake));
    const service = new AgentQueueService(config, sequencer);
    const added: { name: string; data: unknown; opts: { jobId?: string } }[] = [];
    // Stand in for the BullMQ Queue: records what would be enqueued.
    (service as unknown as { queue: unknown }).queue = {
      add: jest.fn((name: string, data: unknown, opts: { jobId?: string }) => {
        added.push({ name, data, opts });
        return Promise.resolve({ id: opts.jobId });
      }),
      close: jest.fn(),
    };
    return { service, added, fake };
  }

  it('enqueues a minimal payload carrying only identifiers', async () => {
    const { service, added } = build();
    await service.enqueueInboundMessage({
      messageId: 'msg-1',
      conversationId: 'conv-1',
      tenantId: 'tenant-1',
    });

    expect(added).toHaveLength(1);
    // No history, no clinical text, no prompt, no credentials in Redis.
    expect(added[0].data).toEqual({
      messageId: 'msg-1',
      conversationId: 'conv-1',
      tenantId: 'tenant-1',
      seq: 1,
    });
  });

  it('derives a stable jobId from the internal Message id', async () => {
    const { service, added } = build();
    await service.enqueueInboundMessage({
      messageId: 'msg-abc',
      conversationId: 'conv-1',
      tenantId: 'tenant-1',
    });
    expect(added[0].opts.jobId).toBe('inbound-message-msg-abc');
    expect(added[0].opts.jobId).toBe(inboundMessageJobId('msg-abc'));
  });

  it('reuses the same jobId when the same message is enqueued again', async () => {
    const { service, added } = build();
    const first = await service.enqueueInboundMessage({
      messageId: 'msg-retry',
      conversationId: 'conv-1',
      tenantId: 'tenant-1',
    });
    const second = await service.enqueueInboundMessage({
      messageId: 'msg-retry',
      conversationId: 'conv-1',
      tenantId: 'tenant-1',
    });
    // BullMQ treats the duplicate id as a no-op, so a redelivery cannot
    // create a second execution.
    expect(first.jobId).toBe(second.jobId);
    expect(added[0].opts.jobId).toBe(added[1].opts.jobId);
  });

  it('assigns increasing order tickets to successive messages of a conversation', async () => {
    const { service, added } = build();
    await service.enqueueInboundMessage({
      messageId: 'm1',
      conversationId: 'conv-1',
      tenantId: 't1',
    });
    await service.enqueueInboundMessage({
      messageId: 'm2',
      conversationId: 'conv-1',
      tenantId: 't1',
    });
    expect((added[0].data as { seq: number }).seq).toBe(1);
    expect((added[1].data as { seq: number }).seq).toBe(2);
  });

  it('throws when the queue was never initialised — never a silent success', async () => {
    const sequencer = new ConversationSequencerService(
      makeRedisService(new FakeRedis()),
    );
    const service = new AgentQueueService(config, sequencer);
    await expect(
      service.enqueueInboundMessage({
        messageId: 'm1',
        conversationId: 'c1',
        tenantId: 't1',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('propagates a Redis failure instead of pretending the job was queued', async () => {
    const fake = new FakeRedis();
    fake.failing = true;
    const { service } = build(fake);
    await expect(
      service.enqueueInboundMessage({
        messageId: 'm1',
        conversationId: 'c1',
        tenantId: 't1',
      }),
    ).rejects.toThrow('redis down');
  });
});
