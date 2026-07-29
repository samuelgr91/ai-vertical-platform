import { ConfigService } from '@nestjs/config';

/**
 * Point 4 — shared contract between the API (producer) and the worker
 * (consumer). Both processes must agree on the queue name, the job name and
 * the jobId shape, so they live here rather than being duplicated.
 */

export const DEFAULT_AGENT_QUEUE_NAME = 'agent-inbound';
export const INBOUND_MESSAGE_JOB = 'inbound-message';

/**
 * The whole job payload.
 *
 * Deliberately minimal: Redis holds an identifier, never conversation
 * history, clinical text, prompts, tokens or credentials. The worker re-reads
 * everything it needs from Postgres, which is also what stops a forged or
 * stale payload from steering execution.
 *
 * `seq` is the per-conversation ordering ticket handed out at enqueue time.
 * `reprocessGeneration` fences delayed events from an older Bull job after an
 * operator deliberately requeues the same logical Message.
 */
export interface InboundMessageJob {
  messageId: string;
  conversationId: string;
  tenantId: string;
  seq: number;
  reprocessGeneration?: number;
}

/**
 * Stable per-message job id. A redelivery of the same webhook resolves to the
 * same id, so BullMQ deduplicates it instead of creating a second execution.
 * Never a fresh uuid per attempt.
 *
 * Separated by '-' rather than ':' on purpose: BullMQ rejects a custom job id
 * containing a colon ("Custom Id cannot contain :"), because that character
 * delimits its own Redis keys. Caught by the real-Redis integration suite —
 * a mocked queue accepts anything.
 */
export function inboundMessageJobId(messageId: string): string {
  return `${INBOUND_MESSAGE_JOB}-${messageId}`;
}

export function queueName(config: ConfigService): string {
  return config.get<string>('AGENT_QUEUE_NAME', DEFAULT_AGENT_QUEUE_NAME);
}

/** Redis connection options shared by Queue and Worker. */
export function queueConnection(config: ConfigService): {
  host: string;
  port: number;
} {
  return {
    host: config.get<string>('REDIS_HOST', 'localhost'),
    port: Number(config.get<string>('REDIS_PORT', '6379')),
  };
}
