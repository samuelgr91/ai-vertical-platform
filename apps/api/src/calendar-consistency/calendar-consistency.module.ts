import { Module } from '@nestjs/common';
import { CalendarModule } from '../calendar/calendar.module';
import { CalendarConflictService } from './calendar-conflict.service';
import { CalendarOutboxProcessor } from './calendar-outbox.processor';
import { CalendarReconciliationService } from './calendar-reconciliation.service';
import { GoogleCalendarSyncService } from './google-calendar-sync.service';
import { GoogleCalendarWatchService } from './google-calendar-watch.service';
import { GoogleCalendarNotificationController } from './google-calendar-notification.controller';

/**
 * Shared Point 12 services. Importing this module does not start a poller, so
 * HTTP API replicas remain producers only.
 */
@Module({
  imports: [CalendarModule],
  controllers: [GoogleCalendarNotificationController],
  providers: [
    CalendarConflictService,
    CalendarOutboxProcessor,
    CalendarReconciliationService,
    GoogleCalendarSyncService,
    GoogleCalendarWatchService,
  ],
  exports: [
    // Re-export the authoritative mutation/lock providers for the standalone
    // scheduler module without constructing a second CalendarModule instance.
    CalendarModule,
    CalendarConflictService,
    CalendarOutboxProcessor,
    CalendarReconciliationService,
    GoogleCalendarSyncService,
    GoogleCalendarWatchService,
  ],
})
export class CalendarConsistencyModule {}
