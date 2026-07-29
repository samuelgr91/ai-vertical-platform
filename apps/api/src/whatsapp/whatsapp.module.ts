import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { WhatsAppSenderService } from './whatsapp-sender.service';

/** Shared by the HTTP API and the worker process. */
@Module({
  imports: [HttpModule],
  providers: [WhatsAppSenderService],
  exports: [WhatsAppSenderService],
})
export class WhatsAppModule {}
