import { Module } from '@nestjs/common';
import { HealthModule } from '../health/health.module';
import { AgentQueueModule } from '../queue/agent-queue.module';
import { OperationsController } from './operations.controller';
import { OperationsService } from './operations.service';

@Module({
  imports: [HealthModule, AgentQueueModule],
  controllers: [OperationsController],
  providers: [OperationsService],
})
export class OperationsModule {}
