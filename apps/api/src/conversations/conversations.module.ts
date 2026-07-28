import { Module } from '@nestjs/common';
import { AiServiceModule } from '../ai-service/ai-service.module';
import { EventsModule } from '../events/events.module';
import { ConversationAgentStateService } from './conversation-agent-state.service';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';

@Module({
  imports: [AiServiceModule, EventsModule],
  controllers: [ConversationsController],
  providers: [ConversationsService, ConversationAgentStateService],
})
export class ConversationsModule {}
