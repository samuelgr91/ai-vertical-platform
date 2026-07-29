import type { ConfigService } from '@nestjs/config';
import type { AgentQueueService } from './agent-queue.service';
import { AgentJobRecoveryService } from './agent-job-recovery.service';
import type { ConversationSequencerService } from './conversation-sequencer.service';
import type { InboundMessageProcessingService } from './inbound-message-processing.service';

const row = {
  id: 'message-1',
  conversationId: 'conversation-1',
  conversation: { tenantId: 'tenant-1' },
};

function build() {
  const bullJob = {
    getState: jest.fn().mockResolvedValue('waiting'),
  };
  const bullQueue = {
    getJob: jest.fn().mockResolvedValue(null),
  };
  const queue = {
    getQueue: jest.fn().mockReturnValue(bullQueue),
    enqueueInboundMessage: jest.fn().mockResolvedValue({
      jobId: 'inbound-message-message-1',
      seq: 1,
      queued: true,
    }),
  } as unknown as AgentQueueService & {
    getQueue: jest.Mock;
    enqueueInboundMessage: jest.Mock;
  };
  const processing = {
    listRecoverable: jest.fn().mockResolvedValue([row]),
    finalizeOrphanedAttempt: jest.fn().mockResolvedValue(undefined),
  } as unknown as InboundMessageProcessingService & {
    listRecoverable: jest.Mock;
    finalizeOrphanedAttempt: jest.Mock;
  };
  const sequencer = {
    getTickets: jest.fn().mockResolvedValue([1]),
    complete: jest.fn().mockResolvedValue(undefined),
  } as unknown as ConversationSequencerService & {
    getTickets: jest.Mock;
    complete: jest.Mock;
  };
  const config = {
    get: jest.fn((_key: string, fallback?: string) => fallback),
  } as unknown as ConfigService;
  return {
    subject: new AgentJobRecoveryService(config, queue, processing, sequencer),
    queue,
    processing,
    sequencer,
    bullQueue,
    bullJob,
  };
}

describe('AgentJobRecoveryService', () => {
  it('re-enqueues a PostgreSQL processing row whose BullMQ job disappeared', async () => {
    const { subject, queue } = build();

    await expect(subject.recoverOnce()).resolves.toBe(1);
    expect(queue.enqueueInboundMessage).toHaveBeenCalledWith({
      messageId: 'message-1',
      conversationId: 'conversation-1',
      tenantId: 'tenant-1',
    });
  });

  it('does not duplicate a job that still exists in Redis', async () => {
    const { subject, queue, bullQueue, bullJob } = build();
    bullQueue.getJob.mockResolvedValue(bullJob);

    await expect(subject.recoverOnce()).resolves.toBe(0);
    expect(queue.enqueueInboundMessage).not.toHaveBeenCalled();
  });

  it('finalizes an exhausted Redis job and releases the conversation sequence', async () => {
    const { subject, processing, sequencer, bullQueue, bullJob } = build();
    bullJob.getState.mockResolvedValue('failed');
    bullQueue.getJob.mockResolvedValue(bullJob);

    await expect(subject.recoverOnce()).resolves.toBe(0);
    expect(processing.finalizeOrphanedAttempt).toHaveBeenCalledWith({
      messageId: 'message-1',
      conversationId: 'conversation-1',
    });
    expect(sequencer.complete).toHaveBeenCalledWith(
      'tenant-1',
      'conversation-1',
      1,
    );
  });

  it('does not overlap two reconciliation scans', async () => {
    const { subject, processing } = build();
    let release!: () => void;
    processing.listRecoverable.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    );

    const first = subject.recoverOnce();
    await Promise.resolve();
    await expect(subject.recoverOnce()).resolves.toBe(0);
    release();
    await expect(first).resolves.toBe(0);
  });
});
