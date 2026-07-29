import { Job, UnrecoverableError } from 'bullmq';
import { normalizeAgentJobError } from './agent-job.errors';
import type { InboundMessageJob } from './agent-queue.constants';
import type { InboundMessageProcessor } from './inbound-message.processor';

/**
 * Shared BullMQ attempt policy used by the production worker and integration
 * tests. Permanent domain failures bypass retries; transient failures retain
 * BullMQ's configured backoff and attempt budget.
 */
export async function processAgentJob(
  processor: InboundMessageProcessor,
  job: Pick<Job<InboundMessageJob>, 'data' | 'id' | 'opts' | 'attemptsMade'>,
  configuredMaxAttempts: number,
): Promise<void> {
  const maxAttempts = Number(job.opts.attempts ?? configuredMaxAttempts);
  try {
    await processor.process(job.data, {
      queueAttempt: job.attemptsMade + 1,
      maxAttempts,
      jobId: String(job.id),
    });
  } catch (error: unknown) {
    const failure = normalizeAgentJobError(error);
    if (!failure.retryable) {
      throw new UnrecoverableError(failure.code);
    }
    throw failure;
  }
}

export function isTerminalQueueFailure(
  job: Pick<Job<InboundMessageJob>, 'opts' | 'attemptsMade'>,
  error: Error,
): boolean {
  const maxAttempts = Number(job.opts.attempts ?? 1);
  return (
    error instanceof UnrecoverableError ||
    job.attemptsMade >= maxAttempts ||
    error.message.toLowerCase().includes('stalled')
  );
}
