import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { EducationSchedulerService } from './education-scheduler.service';
import { PrismaModule } from '../prisma/prisma.module';

@Module({
  imports: [PrismaModule, HttpModule],
  providers: [EducationSchedulerService],
})
export class EducationSchedulerModule {}
