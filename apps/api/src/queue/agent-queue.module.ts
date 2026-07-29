import { Module } from '@nestjs/common';
import { AgentQueueService } from './agent-queue.service';
import { ConversationSequencerService } from './conversation-sequencer.service';
import { InboundMessageProcessingService } from './inbound-message-processing.service';

/**
 * Producer-only module, imported by the HTTP API.
 *
 * It deliberately does NOT provide the job processor: registering a consumer
 * here would start a worker inside every API replica, which is exactly what
 * Point 4 separates. The consumer lives in AgentWorkerModule, bootstrapped by
 * `src/worker.ts`.
 *
 * Redis comes from the global RedisModule created in Point 3 — one library,
 * one connection configuration, no competing client.
 */
@Module({
  providers: [
    AgentQueueService,
    ConversationSequencerService,
    InboundMessageProcessingService,
  ],
  exports: [
    AgentQueueService,
    ConversationSequencerService,
    InboundMessageProcessingService,
  ],
})
export class AgentQueueModule {}
