import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { CalendarController } from './calendar.controller';
import { CalendarService } from './calendar.service';
import { GoogleCalendarService } from './google-calendar.service';
import { CalendarOAuthStateService } from './calendar-oauth-state.service';
import { CalendarAuthorityService } from './calendar-authority.service';
import { CalendarScheduleLockService } from './calendar-schedule-lock.service';
import { CalendarMutationService } from './calendar-mutation.service';

@Module({
  imports: [ConfigModule],
  controllers: [CalendarController],
  providers: [
    CalendarService,
    GoogleCalendarService,
    CalendarOAuthStateService,
    CalendarAuthorityService,
    CalendarScheduleLockService,
    CalendarMutationService,
  ],
  exports: [
    CalendarService,
    GoogleCalendarService,
    CalendarOAuthStateService,
    CalendarAuthorityService,
    CalendarScheduleLockService,
    CalendarMutationService,
  ],
})
export class CalendarModule {}
