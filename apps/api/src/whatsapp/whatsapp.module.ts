import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { WhatsAppInboundAudioService } from './whatsapp-inbound-audio.service';
import { WhatsAppSenderService } from './whatsapp-sender.service';

/** Shared by the HTTP API and the worker process. */
@Module({
  imports: [HttpModule, ConfigModule],
  providers: [WhatsAppInboundAudioService, WhatsAppSenderService],
  exports: [WhatsAppInboundAudioService, WhatsAppSenderService],
})
export class WhatsAppModule {}
