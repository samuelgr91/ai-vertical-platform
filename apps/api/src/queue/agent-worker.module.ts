import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnv } from '../common/env.validation';
import { ConversationsModule } from '../conversations/conversations.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { ConversationSequencerService } from './conversation-sequencer.service';
import { InboundMessageProcessor } from './inbound-message.processor';

/**
 * Point 4 — the consumer side, bootstrapped by `src/worker.ts`.
 *
 * Deliberately NOT imported by AppModule: the HTTP API must never start a
 * consumer, or every API replica would silently become a worker and the two
 * could not be scaled apart.
 *
 * ConversationsModule brings the Point 3 runner (lock + agent + state
 * mutations), which the processor reuses rather than reimplementing.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
      envFilePath: '.env',
    }),
    PrismaModule,
    RedisModule,
    WhatsAppModule,
    ConversationsModule,
  ],
  providers: [InboundMessageProcessor, ConversationSequencerService],
  exports: [InboundMessageProcessor, ConversationSequencerService],
})
export class AgentWorkerModule {}
