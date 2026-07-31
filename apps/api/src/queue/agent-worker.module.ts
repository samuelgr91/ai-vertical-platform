import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateWorkerEnv } from '../common/env.validation';
import { ConversationsModule } from '../conversations/conversations.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { AgentJobRecoveryService } from './agent-job-recovery.service';
import { AgentQueueModule } from './agent-queue.module';
import { InboundMessageProcessor } from './inbound-message.processor';
import { OutboundDeliveryService } from './outbound-delivery.service';
import { ObservabilityModule } from '../observability/observability.module';
import { CalendarConsistencyWorkerModule } from '../calendar-consistency/calendar-consistency-worker.module';
import { EventsWorkerModule } from '../events/events-worker.module';
import { WORKER_ENV_FILE_PATHS } from '../common/env-files';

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
      validate: validateWorkerEnv,
      envFilePath: [...WORKER_ENV_FILE_PATHS],
    }),
    ObservabilityModule,
    PrismaModule,
    RedisModule,
    AgentQueueModule,
    WhatsAppModule,
    ConversationsModule,
    // Point 12: only this standalone process polls the transactional Calendar
    // outbox and performs periodic reconciliation.
    CalendarConsistencyWorkerModule,
    // Point 13: releases expired replacement holds. Kept out of AppModule so
    // HTTP replicas never multiply background polling loops.
    EventsWorkerModule,
  ],
  providers: [
    AgentJobRecoveryService,
    InboundMessageProcessor,
    OutboundDeliveryService,
  ],
  exports: [AgentJobRecoveryService, InboundMessageProcessor],
})
export class AgentWorkerModule {}
