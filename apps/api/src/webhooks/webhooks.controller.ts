import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { MetaWebhookSignatureGuard } from './meta-webhook-signature.guard';
import { WebhookRateLimitGuard } from './webhook-rate-limit.guard';
import { WebhooksService } from './webhooks.service';

@ApiTags('Webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooksService: WebhooksService) {}

  @Public()
  @Get('whatsapp/:tenantSlug')
  @UseGuards(WebhookRateLimitGuard)
  async challenge(
    @Param('tenantSlug') tenantSlug: string,
    @Query('hub.mode') mode: string,
    @Query('hub.challenge') hubChallenge: string,
    @Query('hub.verify_token') verifyToken: string,
    @Res() res: Response,
  ) {
    const result = await this.webhooksService.verifyWhatsAppChallenge(
      tenantSlug,
      mode,
      hubChallenge,
      verifyToken,
    );
    if (result !== null) return res.status(200).send(result);
    return res.status(403).json({ error: 'Forbidden' });
  }

  @Public()
  @Post('whatsapp/:tenantSlug')
  @HttpCode(200)
  @UseGuards(MetaWebhookSignatureGuard, WebhookRateLimitGuard)
  async receive(
    @Param('tenantSlug') tenantSlug: string,
    @Body() body: Record<string, unknown>,
  ) {
    await this.webhooksService.handleWhatsAppMessage(tenantSlug, body);
    return { ok: true };
  }
}
