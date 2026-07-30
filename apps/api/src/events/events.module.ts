import { Module } from '@nestjs/common';
import { CalendarModule } from '../calendar/calendar.module';
import { CalendarConsistencyModule } from '../calendar-consistency/calendar-consistency.module';
import { RedisModule } from '../redis/redis.module';
import { EventRescheduleService } from './event-reschedule.service';
import { EventsController } from './events.controller';
import { EventsService } from './events.service';

@Module({
  imports: [CalendarModule, CalendarConsistencyModule, RedisModule],
  controllers: [EventsController],
  providers: [EventsService, EventRescheduleService],
  exports: [EventsService, EventRescheduleService],
})
export class EventsModule {}
