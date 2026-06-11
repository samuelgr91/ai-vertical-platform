import { Module } from '@nestjs/common';
import { AiServiceModule } from '../ai-service/ai-service.module';
import { SharedDocumentsController } from './shared-documents.controller';
import { SharedDocumentsService } from './shared-documents.service';

@Module({
  imports: [AiServiceModule],
  controllers: [SharedDocumentsController],
  providers: [SharedDocumentsService],
  exports: [SharedDocumentsService],
})
export class SharedDocumentsModule {}
