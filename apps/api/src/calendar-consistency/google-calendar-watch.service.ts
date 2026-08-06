import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { CalendarService } from '../calendar/calendar.service';
import { GoogleCalendarService } from '../calendar/google-calendar.service';
import { safeErrorSummary } from '../common/security/safe-error';
import { GoogleCalendarConnectionStatus } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class GoogleCalendarWatchService {
  private readonly logger = new Logger(GoogleCalendarWatchService.name);
  /**
   * Every worker process renews each active channel once after it starts.
   * Besides recovering channels that expired while the worker was offline,
   * this makes a restarted worker replace channels that still point at an old
   * public callback URL (for example after an ngrok URL rotation).
   */
  private readonly processStartedAt = new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly calendar: CalendarService,
    private readonly google: GoogleCalendarService,
    private readonly config: ConfigService,
  ) {}

  async renewDue(): Promise<number> {
    const address = this.config.get<string>('GOOGLE_CALENDAR_WEBHOOK_URL');
    if (!address) return 0;
    if (!address.startsWith('https://')) {
      this.logger.warn(
        'Google Calendar webhook ignorado: URL precisa usar HTTPS',
      );
      return 0;
    }
    const renewBeforeMs = this.positive(
      'GOOGLE_CALENDAR_WATCH_RENEW_BEFORE_MS',
      24 * 60 * 60_000,
    );
    const connections = await this.prisma.googleCalendarConnection.findMany({
      where: {
        status: {
          in: [
            GoogleCalendarConnectionStatus.ACTIVE,
            GoogleCalendarConnectionStatus.REQUIRES_FULL_SYNC,
            GoogleCalendarConnectionStatus.ERROR,
          ],
        },
        OR: [
          { watchExpiresAt: null },
          { watchExpiresAt: { lt: new Date(Date.now() + renewBeforeMs) } },
          { watchRegisteredAt: null },
          { watchRegisteredAt: { lt: this.processStartedAt } },
        ],
      },
      take: this.positive('GOOGLE_CALENDAR_WATCH_BATCH_SIZE', 10),
      orderBy: { watchExpiresAt: 'asc' },
    });
    for (const connection of connections) {
      try {
        await this.register(connection, address);
      } catch (error) {
        this.logger.warn(
          `Google watch deferred for connection ${connection.id} (${safeErrorSummary(error)})`,
        );
      }
    }
    return connections.length;
  }

  private async register(
    connection: {
      id: string;
      tenantId: string;
      professionalId: string | null;
      calendarId: string;
      watchChannelId: string | null;
      watchResourceId: string | null;
    },
    address: string,
  ): Promise<void> {
    const credentials = await this.calendar.getGoogleTokensFor(
      connection.tenantId,
      connection.professionalId ?? undefined,
    );
    const channelId = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const ttlSeconds = Math.min(
      604_800,
      this.positive('GOOGLE_CALENDAR_WATCH_TTL_SECONDS', 604_800),
    );
    const watch = await this.google.watchEvents(
      credentials.accessToken,
      credentials.refreshToken,
      connection.calendarId,
      { channelId, address, token, ttlSeconds },
    );
    const updated = await this.prisma.googleCalendarConnection.updateMany({
      where: { id: connection.id },
      data: {
        watchChannelId: channelId,
        watchResourceId: watch.resourceId,
        watchTokenHash: createHash('sha256')
          .update(token, 'utf8')
          .digest('hex'),
        watchExpiresAt: watch.expiresAt,
        watchRegisteredAt: new Date(),
        syncRequestedAt: new Date(),
      },
    });
    if (updated.count !== 1) return;

    if (connection.watchChannelId && connection.watchResourceId) {
      await this.google
        .stopWatch(
          credentials.accessToken,
          credentials.refreshToken,
          connection.watchChannelId,
          connection.watchResourceId,
        )
        .catch(() => {
          // The old channel expires by itself and its token no longer matches
          // the active row, so it cannot schedule a trusted sync.
        });
    }
  }

  private positive(name: string, fallback: number): number {
    const value = Number(this.config.get<string>(name, String(fallback)));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }
}
