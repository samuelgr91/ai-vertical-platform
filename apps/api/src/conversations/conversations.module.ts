import { Module } from '@nestjs/common';
import { AiServiceModule } from '../ai-service/ai-service.module';
import { EventsModule } from '../events/events.module';
import { AgentQueueModule } from '../queue/agent-queue.module';
import { ConversationAgentRunnerService } from './conversation-agent-runner.service';
import { ConversationAgentStateService } from './conversation-agent-state.service';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';

@Module({
  imports: [AiServiceModule, AgentQueueModule, EventsModule],
  controllers: [ConversationsController],
  providers: [
    ConversationsService,
    ConversationAgentStateService,
    ConversationAgentRunnerService,
  ],
  // The runner is exported so the webhook uses the SAME locked path.
  exports: [ConversationAgentRunnerService],
})
export class ConversationsModule {}
