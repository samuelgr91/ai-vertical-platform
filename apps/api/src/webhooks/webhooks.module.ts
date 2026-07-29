import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { AgentQueueModule } from '../queue/agent-queue.module';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  // Point 4: the webhook is a PRODUCER only. It no longer imports the agent
  // runner — the worker process owns that path now.
  imports: [HttpModule, ConfigModule, AgentQueueModule],
  controllers: [WebhooksController],
  providers: [WebhooksService],
})
export class WebhooksModule {}
