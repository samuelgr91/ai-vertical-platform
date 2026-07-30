import { Module } from '@nestjs/common';
import { EventsModule } from './events.module';
import { EventRescheduleExpirationScheduler } from './event-reschedule-expiration.scheduler';

/** Consumer-only Point 13 expiry loop. */
@Module({
  imports: [EventsModule],
  providers: [EventRescheduleExpirationScheduler],
  exports: [EventRescheduleExpirationScheduler],
})
export class EventsWorkerModule {}
