import { Module } from '@nestjs/common';
import { AgentQueueModule } from '../queue/agent-queue.module';
import { MetaWebhookSignatureGuard } from './meta-webhook-signature.guard';
import { WebhookRateLimitGuard } from './webhook-rate-limit.guard';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

@Module({
  // Point 4: the webhook is a PRODUCER only. It no longer imports the agent
  // runner — the worker process owns that path now.
  imports: [AgentQueueModule],
  controllers: [WebhooksController],
  providers: [
    WebhooksService,
    MetaWebhookSignatureGuard,
    WebhookRateLimitGuard,
  ],
})
export class WebhooksModule {}
