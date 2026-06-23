import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { StudioProjectsController } from './studio-projects.controller';
import { StudioProjectsService } from './studio-projects.service';

@Module({
  imports: [PrismaModule],
  controllers: [StudioProjectsController],
  providers: [StudioProjectsService],
  exports: [StudioProjectsService],
})
export class StudioProjectsModule {}
