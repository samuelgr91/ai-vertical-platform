import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { APP_GUARD } from '@nestjs/core';
import { AiServiceModule } from './ai-service/ai-service.module';
import { AuthModule } from './auth/auth.module';
import { AgentQueueModule } from './queue/agent-queue.module';
import { RedisModule } from './redis/redis.module';
import { StorageModule } from './storage/storage.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { CasesModule } from './cases/cases.module';
import { validateEnv } from './common/env.validation';
import { ContactsModule } from './contacts/contacts.module';
import { DatabaseModule } from './database/database.module';
import { AgentsModule } from './agents/agents.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { ApprovalsModule } from './approvals/approvals.module';
import { ConversationsModule } from './conversations/conversations.module';
import { DocumentsModule } from './documents/documents.module';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { EventsModule } from './events/events.module';
import { NotificationsModule } from './notifications/notifications.module';
import { SearchModule } from './search/search.module';
import { TenantsModule } from './tenants/tenants.module';
import { UsersModule } from './users/users.module';
import { ReportsModule } from './reports/reports.module';
import { MailModule } from './mail/mail.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { PlansModule } from './plans/plans.module';
import { SharedDocumentsModule } from './shared-documents/shared-documents.module';
import { CalendarModule } from './calendar/calendar.module';
import { ProfessionalsModule } from './professionals/professionals.module';
import { StudentProfilesModule } from './student-profiles/student-profiles.module';
import { StudioProjectsModule } from './studio-projects/studio-projects.module';
import { EducationSchedulerModule } from './education/education-scheduler.module';
import { ObservabilityModule } from './observability/observability.module';
import { OperationsModule } from './operations/operations.module';
import { API_ENV_FILE_PATHS } from './common/env-files';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
      envFilePath: [...API_ENV_FILE_PATHS],
    }),
    // Point 9: correlation, sanitized audit events and process metrics. Kept
    // horizontal so every vertical shares the same operational contract.
    ObservabilityModule,
    PrismaModule,
    StorageModule,
    // Global: one Redis connection + the per-conversation lock (Point 3).
    RedisModule,
    // Point 4: producer only. The consumer lives in AgentWorkerModule, which
    // this module deliberately does NOT import.
    AgentQueueModule,
    AuthModule,
    AiServiceModule,
    HealthModule,
    DatabaseModule,
    TenantsModule,
    ContactsModule,
    CasesModule,
    DocumentsModule,
    ConversationsModule,
    AgentsModule,
    ApprovalsModule,
    DashboardModule,
    EventsModule,
    NotificationsModule,
    UsersModule,
    SearchModule,
    ReportsModule,
    OperationsModule,
    MailModule,
    WebhooksModule,
    PlansModule,
    SharedDocumentsModule,
    CalendarModule,
    ProfessionalsModule,
    StudentProfilesModule,
    StudioProjectsModule,
    ScheduleModule.forRoot(),
    EducationSchedulerModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
  ],
})
export class AppModule {}
