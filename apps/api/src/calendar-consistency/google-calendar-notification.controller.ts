import { Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { Public } from '../auth/decorators/public.decorator';
import { createHash } from 'node:crypto';
import { GoogleCalendarSyncService } from './google-calendar-sync.service';

@Controller('calendar/google')
export class GoogleCalendarNotificationController {
  constructor(private readonly sync: GoogleCalendarSyncService) {}

  @Public()
  @Post('notifications')
  @HttpCode(204)
  async notify(
    @Headers('x-goog-channel-id') channelId?: string,
    @Headers('x-goog-resource-id') resourceId?: string,
    @Headers('x-goog-channel-token') token?: string,
  ): Promise<void> {
    // Google sends no useful body. Unknown/stale channels receive the same 204
    // as valid ones, avoiding an ownership oracle while stopping retries for
    // channels we deliberately replaced.
    if (!channelId || !resourceId || !token) return;
    await this.sync.requestFromNotification({
      channelId,
      resourceId,
      tokenHash: createHash('sha256').update(token, 'utf8').digest('hex'),
    });
  }
}
