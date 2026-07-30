import { Module } from '@nestjs/common';
import { CalendarModule } from '../calendar/calendar.module';
import { CalendarConsistencyModule } from '../calendar-consistency/calendar-consistency.module';
import { EventsController } from './events.controller';
import { EventsService } from './events.service';

@Module({
  imports: [CalendarModule, CalendarConsistencyModule],
  controllers: [EventsController],
  providers: [EventsService],
  exports: [EventsService],
})
export class EventsModule {}
