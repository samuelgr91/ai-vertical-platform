import { Module } from '@nestjs/common';
import { CalendarModule } from '../calendar/calendar.module';
import { CalendarConflictService } from './calendar-conflict.service';
import { CalendarOutboxProcessor } from './calendar-outbox.processor';
import { CalendarReconciliationService } from './calendar-reconciliation.service';

/**
 * Shared Point 12 services. Importing this module does not start a poller, so
 * HTTP API replicas remain producers only.
 */
@Module({
  imports: [CalendarModule],
  providers: [
    CalendarConflictService,
    CalendarOutboxProcessor,
    CalendarReconciliationService,
  ],
  exports: [
    CalendarConflictService,
    CalendarOutboxProcessor,
    CalendarReconciliationService,
  ],
})
export class CalendarConsistencyModule {}
