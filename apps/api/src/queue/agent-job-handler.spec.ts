import { UnrecoverableError } from 'bullmq';
import { AgentJobError } from './agent-job.errors';
import { isTerminalQueueFailure, processAgentJob } from './agent-job-handler';
import type { InboundMessageProcessor } from './inbound-message.processor';

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: 'stable-job',
    data: {
      messageId: 'message-1',
      conversationId: 'conversation-1',
      tenantId: 'tenant-1',
      seq: 1,
    },
    opts: { attempts: 3 },
    attemptsMade: 0,
    ...overrides,
  } as never;
}

describe('agent BullMQ attempt policy', () => {
  it('passes the stable job identity and attempt number to the processor', async () => {
    const processor = {
      process: jest.fn().mockResolvedValue(undefined),
    } as unknown as InboundMessageProcessor & { process: jest.Mock };

    await processAgentJob(processor, job({ attemptsMade: 1 }), 3);

    expect(processor.process).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'message-1' }),
      {
        queueAttempt: 2,
        maxAttempts: 3,
        jobId: 'stable-job',
      },
    );
  });

  it('lets retryable failures reach BullMQ retry/backoff', async () => {
    const failure = new AgentJobError('AGENT_UNAVAILABLE', true);
    const processor = {
      process: jest.fn().mockRejectedValue(failure),
    } as unknown as InboundMessageProcessor & { process: jest.Mock };

    await expect(processAgentJob(processor, job(), 3)).rejects.toBe(failure);
  });

  it('turns a permanent domain failure into UnrecoverableError', async () => {
    const processor = {
      process: jest
        .fn()
        .mockRejectedValue(new AgentJobError('WHATSAPP_PERMANENT', false)),
    } as unknown as InboundMessageProcessor & { process: jest.Mock };

    await expect(processAgentJob(processor, job(), 3)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
  });

  it('sanitizes unknown infrastructure failures before BullMQ persists them', async () => {
    const processor = {
      process: jest.fn().mockRejectedValue(new Error('postgresql://secret')),
    } as unknown as InboundMessageProcessor & { process: jest.Mock };

    await expect(processAgentJob(processor, job(), 3)).rejects.toMatchObject({
      code: 'PROCESSING_INFRASTRUCTURE',
      message: 'Falha temporária de infraestrutura.',
      retryable: true,
    });
  });

  it('recognizes exhausted, permanent and stalled jobs as terminal', () => {
    expect(
      isTerminalQueueFailure(job({ attemptsMade: 3 }), new Error('temporary')),
    ).toBe(true);
    expect(
      isTerminalQueueFailure(job(), new UnrecoverableError('permanent')),
    ).toBe(true);
    expect(
      isTerminalQueueFailure(job(), new Error('job stalled more than limit')),
    ).toBe(true);
    expect(isTerminalQueueFailure(job(), new Error('temporary'))).toBe(false);
  });
});
