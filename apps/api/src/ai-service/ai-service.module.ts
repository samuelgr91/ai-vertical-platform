import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { AiServiceController } from './ai-service.controller';
import { AiServiceService } from './ai-service.service';

@Module({
  imports: [
    HttpModule.register({
      timeout: 10000,
      maxRedirects: 3,
    }),
  ],
  controllers: [AiServiceController],
  providers: [AiServiceService],
  exports: [AiServiceService],
})
export class AiServiceModule {}
