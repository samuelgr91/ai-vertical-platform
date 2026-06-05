import { Module } from '@nestjs/common';
import { AiServiceModule } from '../ai-service/ai-service.module';
import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';

@Module({
  imports: [AiServiceModule],
  controllers: [AgentsController],
  providers: [AgentsService],
})
export class AgentsModule {}
