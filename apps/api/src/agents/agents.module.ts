import { Module } from '@nestjs/common';
import { AiServiceModule } from '../ai-service/ai-service.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';

@Module({
  imports: [AiServiceModule, NotificationsModule],
  controllers: [AgentsController],
  providers: [AgentsService],
})
export class AgentsModule {}
