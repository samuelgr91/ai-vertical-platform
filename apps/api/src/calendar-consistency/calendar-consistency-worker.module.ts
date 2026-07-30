import { Module } from '@nestjs/common';
import { CalendarConsistencyModule } from './calendar-consistency.module';
import { CalendarConsistencyScheduler } from './calendar-consistency.scheduler';

/**
 * Consumer-only module. AgentWorkerModule imports it; AppModule deliberately
 * does not, so API scaling cannot accidentally multiply outbox pollers.
 */
@Module({
  imports: [CalendarConsistencyModule],
  providers: [CalendarConsistencyScheduler],
  exports: [CalendarConsistencyScheduler],
})
export class CalendarConsistencyWorkerModule {}
