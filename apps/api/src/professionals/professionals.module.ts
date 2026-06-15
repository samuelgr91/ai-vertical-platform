import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { CalendarModule } from '../calendar/calendar.module';
import { ProfessionalsController } from './professionals.controller';
import { ProfessionalsService } from './professionals.service';

@Module({
  imports: [EventsModule, CalendarModule],
  controllers: [ProfessionalsController],
  providers: [ProfessionalsService],
  exports: [ProfessionalsService],
})
export class ProfessionalsModule {}
