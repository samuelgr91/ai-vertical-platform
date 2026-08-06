import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { google, calendar_v3 } from 'googleapis';
import {
  GoogleBusyInterval,
  GoogleEventChangesPage,
  GoogleRemoteEventChange,
  GoogleWatchRegistration,
} from './calendar.types';

const TZ = 'America/Sao_Paulo';
const BUSINESS_START_H = 8;
const BUSINESS_END_H = 18;

@Injectable()
export class GoogleCalendarService {
  private readonly logger = new Logger(GoogleCalendarService.name);

  constructor(private readonly config: ConfigService) {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private createOAuth2Client(): any {
    return new google.auth.OAuth2(
      this.config.get<string>('GOOGLE_CLIENT_ID'),
      this.config.get<string>('GOOGLE_CLIENT_SECRET'),
      this.config.get<string>('GOOGLE_REDIRECT_URI'),
    );
  }

  getAuthUrl(state: string): string {
    const client = this.createOAuth2Client();
    return client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: [
        'https://www.googleapis.com/auth/calendar',
        'https://www.googleapis.com/auth/calendar.events',
        'https://www.googleapis.com/auth/userinfo.email',
      ],
      state,
    });
  }

  async getConnectedEmail(
    accessToken: string,
    refreshToken: string,
  ): Promise<string> {
    try {
      const client = this.createOAuth2Client();
      client.setCredentials({
        access_token: accessToken,
        refresh_token: refreshToken,
      });
      const oauth2 = google.oauth2({ version: 'v2', auth: client });
      const res = await oauth2.userinfo.get();
      return res.data.email ?? '';
    } catch {
      return '';
    }
  }

  async exchangeCode(
    code: string,
  ): Promise<{ accessToken: string; refreshToken: string; expiry: number }> {
    const client = this.createOAuth2Client();
    const { tokens } = (await client.getToken(code)) as {
      tokens: {
        access_token?: string;
        refresh_token?: string;
        expiry_date?: number;
      };
    };
    return {
      accessToken: tokens.access_token ?? '',
      refreshToken: tokens.refresh_token ?? '',
      expiry: tokens.expiry_date ?? 0,
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private buildClient(
    accessToken: string,
    refreshToken: string,
  ): { client: any; cal: calendar_v3.Calendar } {
    const client = this.createOAuth2Client();
    client.setCredentials({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    const cal = google.calendar({ version: 'v3', auth: client });
    return { client, cal };
  }

  async listCalendars(
    accessToken: string,
    refreshToken: string,
  ): Promise<{ id: string; name: string; primary: boolean }[]> {
    const { cal } = this.buildClient(accessToken, refreshToken);
    const res = await cal.calendarList.list();
    return (res.data.items ?? []).map((c) => ({
      id: c.id ?? '',
      name: c.summary ?? '',
      primary: c.primary ?? false,
    }));
  }

  async getAvailableSlots(
    accessToken: string,
    refreshToken: string,
    calendarId: string,
    date: string,
    durationMins = 30,
  ): Promise<string[]> {
    const { cal } = this.buildClient(accessToken, refreshToken);

    const dayStartBRT = new Date(
      `${date}T${String(BUSINESS_START_H).padStart(2, '0')}:00:00-03:00`,
    );
    const dayEndBRT = new Date(
      `${date}T${String(BUSINESS_END_H).padStart(2, '0')}:00:00-03:00`,
    );

    const freeBusyRes = await cal.freebusy.query({
      requestBody: {
        timeMin: dayStartBRT.toISOString(),
        timeMax: dayEndBRT.toISOString(),
        timeZone: TZ,
        items: [{ id: calendarId }],
      },
    });

    const busy = (freeBusyRes.data.calendars?.[calendarId]?.busy ?? []).map(
      (b) => ({
        start: new Date(b.start ?? '').getTime(),
        end: new Date(b.end ?? '').getTime(),
      }),
    );

    const slots: string[] = [];
    let cur = new Date(dayStartBRT);
    const slotMs = durationMins * 60_000;
    const nowWithLead = Date.now() + 5 * 60_000;

    while (cur.getTime() + slotMs <= dayEndBRT.getTime()) {
      const slotStart = cur.getTime();
      const slotEnd = slotStart + slotMs;
      if (slotStart >= nowWithLead) {
        const isOverlap = busy.some(
          (b) => slotStart < b.end && slotEnd > b.start,
        );
        if (!isOverlap) slots.push(cur.toISOString());
      }
      cur = new Date(slotEnd);
    }

    return slots;
  }

  async createEvent(
    accessToken: string,
    refreshToken: string,
    calendarId: string,
    event: {
      title: string;
      startsAt: string;
      durationMins?: number;
      contactName?: string;
      description?: string;
      externalId?: string;
      platformEventId?: string;
    },
  ): Promise<{ googleEventId: string; htmlLink: string }> {
    const { cal } = this.buildClient(accessToken, refreshToken);

    const start = new Date(event.startsAt);
    const end = new Date(start.getTime() + (event.durationMins ?? 30) * 60_000);
    const ownershipId = event.platformEventId ?? event.externalId;

    try {
      const res = await cal.events.insert({
        calendarId,
        requestBody: {
          ...(event.externalId ? { id: event.externalId } : {}),
          summary: event.title,
          description:
            event.description ??
            (event.contactName ? `Paciente: ${event.contactName}` : undefined),
          start: { dateTime: start.toISOString(), timeZone: TZ },
          end: { dateTime: end.toISOString(), timeZone: TZ },
          ...(ownershipId
            ? {
                extendedProperties: {
                  private: {
                    platformEventId: ownershipId,
                    platformSource: 'ai-vertical-platform',
                  },
                },
              }
            : {}),
        },
      });

      return {
        googleEventId: res.data.id ?? event.externalId ?? '',
        htmlLink: res.data.htmlLink ?? '',
      };
    } catch (error) {
      const status = googleStatus(error);
      if (status !== 409 || !event.externalId) throw error;

      // A prior attempt may have reached Google and crashed before committing
      // the outbox result. Verify ownership of the deterministic id before
      // treating the 409 as a successful replay.
      const existing = await cal.events.get({
        calendarId,
        eventId: event.externalId,
      });
      if (
        existing.data.extendedProperties?.private?.platformEventId !==
        ownershipId
      ) {
        const collision = new Error('Deterministic Google event id collision');
        Object.assign(collision, { code: 409 });
        throw collision;
      }
      return {
        googleEventId: existing.data.id ?? event.externalId,
        htmlLink: existing.data.htmlLink ?? '',
      };
    }
  }

  async updateEvent(
    accessToken: string,
    refreshToken: string,
    calendarId: string,
    googleEventId: string,
    patch: { title?: string; startsAt?: string; durationMins?: number },
  ): Promise<void> {
    const { cal } = this.buildClient(accessToken, refreshToken);
    const existing = await cal.events.get({
      calendarId,
      eventId: googleEventId,
    });
    const body: calendar_v3.Schema$Event = { ...existing.data };

    if (patch.title) body.summary = patch.title;
    if (patch.startsAt) {
      const start = new Date(patch.startsAt);
      const end = new Date(
        start.getTime() + (patch.durationMins ?? 30) * 60_000,
      );
      body.start = { dateTime: start.toISOString(), timeZone: TZ };
      body.end = { dateTime: end.toISOString(), timeZone: TZ };
    }

    await cal.events.update({
      calendarId,
      eventId: googleEventId,
      requestBody: body,
    });
  }

  async deleteEvent(
    accessToken: string,
    refreshToken: string,
    calendarId: string,
    googleEventId: string,
  ): Promise<void> {
    const { cal } = this.buildClient(accessToken, refreshToken);
    try {
      await cal.events.delete({ calendarId, eventId: googleEventId });
    } catch (error) {
      const status = googleStatus(error);
      if (status === 404 || status === 410) return;
      throw error;
    }
  }

  /**
   * Fetch a single event from GCal. Returns null when the event no longer exists
   * (404 not found / 410 gone) OR when GCal reports it as cancelled — caller treats
   * both as "doctor removed this externally". Used by EventsService reconciliation
   * to detect orphaned DB rows on the my_appointments path.
   */
  async getEvent(
    accessToken: string,
    refreshToken: string,
    calendarId: string,
    googleEventId: string,
  ): Promise<{
    startsAt: string;
    endsAt: string;
    status: string;
    platformEventId?: string;
  } | null> {
    const { cal } = this.buildClient(accessToken, refreshToken);
    try {
      const res = await cal.events.get({ calendarId, eventId: googleEventId });
      if (res.data.status === 'cancelled') return null;
      const startDateTime = res.data.start?.dateTime;
      const endDateTime = res.data.end?.dateTime;
      if (!startDateTime || !endDateTime) return null;
      return {
        startsAt: new Date(startDateTime).toISOString(),
        endsAt: new Date(endDateTime).toISOString(),
        status: res.data.status ?? 'confirmed',
        platformEventId:
          res.data.extendedProperties?.private?.platformEventId ?? undefined,
      };
    } catch (err: unknown) {
      const e = err as { code?: number; response?: { status?: number } };
      const status = e.code ?? e.response?.status;
      if (status === 404 || status === 410) return null;
      throw err;
    }
  }

  /**
   * Detailed busy query used at the booking linearisation point. Unlike
   * FreeBusy it returns event ids, allowing a reschedule to ignore only the
   * appointment currently being moved while every other opaque event vetoes
   * the slot.
   */
  async getBusyIntervals(
    accessToken: string,
    refreshToken: string,
    calendarId: string,
    timeMin: string,
    timeMax: string,
  ): Promise<GoogleBusyInterval[]> {
    const { cal } = this.buildClient(accessToken, refreshToken);
    const result: GoogleBusyInterval[] = [];
    let pageToken: string | undefined;
    do {
      const page = await cal.events.list({
        calendarId,
        timeMin,
        timeMax,
        pageToken,
        singleEvents: true,
        showDeleted: false,
        maxResults: 2500,
      });
      for (const item of page.data.items ?? []) {
        if (
          !item.id ||
          item.status === 'cancelled' ||
          item.transparency === 'transparent'
        ) {
          continue;
        }
        const interval = normalizeInterval(item);
        if (!interval) continue;
        result.push({
          googleEventId: item.id,
          startsAt: interval.startsAt,
          endsAt: interval.endsAt,
          platformEventId:
            item.extendedProperties?.private?.platformEventId ?? undefined,
        });
      }
      pageToken = page.data.nextPageToken ?? undefined;
    } while (pageToken);
    return result;
  }

  async listEventChanges(
    accessToken: string,
    refreshToken: string,
    calendarId: string,
    options: {
      syncToken?: string;
      pageToken?: string;
      initialTimeMin?: string;
    },
  ): Promise<GoogleEventChangesPage> {
    const { cal } = this.buildClient(accessToken, refreshToken);
    const page = await cal.events.list({
      calendarId,
      pageToken: options.pageToken,
      syncToken: options.syncToken,
      ...(!options.syncToken && options.initialTimeMin
        ? { timeMin: options.initialTimeMin }
        : {}),
      singleEvents: true,
      showDeleted: true,
      maxResults: 2500,
    });
    return {
      items: (page.data.items ?? [])
        .map(normalizeRemoteChange)
        .filter((item): item is GoogleRemoteEventChange => item !== null),
      nextPageToken: page.data.nextPageToken ?? undefined,
      nextSyncToken: page.data.nextSyncToken ?? undefined,
    };
  }

  async watchEvents(
    accessToken: string,
    refreshToken: string,
    calendarId: string,
    input: {
      channelId: string;
      address: string;
      token: string;
      ttlSeconds: number;
    },
  ): Promise<GoogleWatchRegistration> {
    const { cal } = this.buildClient(accessToken, refreshToken);
    const response = await cal.events.watch({
      calendarId,
      requestBody: {
        id: input.channelId,
        type: 'web_hook',
        address: input.address,
        token: input.token,
        params: { ttl: String(input.ttlSeconds) },
      },
    });
    if (!response.data.resourceId) {
      throw new Error('Google watch response omitted resourceId');
    }
    const expiration = Number(response.data.expiration);
    return {
      resourceId: response.data.resourceId,
      expiresAt: new Date(
        Number.isFinite(expiration)
          ? expiration
          : Date.now() + input.ttlSeconds * 1000,
      ),
    };
  }

  async stopWatch(
    accessToken: string,
    refreshToken: string,
    channelId: string,
    resourceId: string,
  ): Promise<void> {
    const { cal } = this.buildClient(accessToken, refreshToken);
    try {
      await cal.channels.stop({
        requestBody: { id: channelId, resourceId },
      });
    } catch (error) {
      const status = googleStatus(error);
      if (status === 404 || status === 410) return;
      throw error;
    }
  }

  /**
   * Refresh result. The previous shape (`{...} | null`) conflated "still valid"
   * with "refresh failed" — callers couldn't tell the difference and would
   * silently keep using an expired token on failure. The discriminated union
   * lets callers stamp `disconnectedAt` on `failed` only.
   */
  async refreshIfNeeded(
    accessToken: string,
    refreshToken: string,
    expiry: number,
  ): Promise<
    | { status: 'fresh' }
    | { status: 'refreshed'; accessToken: string; expiry: number }
    | { status: 'failed'; error: string }
  > {
    if (expiry > 0 && Date.now() < expiry - 60_000) return { status: 'fresh' };
    try {
      const client = this.createOAuth2Client();
      client.setCredentials({ refresh_token: refreshToken });
      const result = (await client.refreshAccessToken()) as {
        credentials: { access_token?: string; expiry_date?: number };
      };
      return {
        status: 'refreshed',
        accessToken: result.credentials.access_token ?? accessToken,
        expiry: result.credentials.expiry_date ?? 0,
      };
    } catch (err) {
      this.logger.warn(`Token refresh failed: ${String(err)}`);
      return { status: 'failed', error: String(err) };
    }
  }
}

function googleStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = error as {
    code?: unknown;
    response?: { status?: unknown };
  };
  if (typeof value.code === 'number') return value.code;
  if (typeof value.response?.status === 'number') return value.response.status;
  return undefined;
}

function normalizeInterval(
  item: calendar_v3.Schema$Event,
): { startsAt: string; endsAt: string; allDay: boolean } | null {
  const startRaw = item.start?.dateTime ?? item.start?.date;
  const endRaw = item.end?.dateTime ?? item.end?.date;
  if (!startRaw || !endRaw) return null;
  const allDay = !item.start?.dateTime;
  const start = allDay
    ? new Date(`${startRaw}T00:00:00-03:00`)
    : new Date(startRaw);
  const end = allDay ? new Date(`${endRaw}T00:00:00-03:00`) : new Date(endRaw);
  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    end.getTime() <= start.getTime()
  ) {
    return null;
  }
  return {
    startsAt: start.toISOString(),
    endsAt: end.toISOString(),
    allDay,
  };
}

function normalizeRemoteChange(
  item: calendar_v3.Schema$Event,
): GoogleRemoteEventChange | null {
  if (!item.id) return null;
  const interval = normalizeInterval(item);
  const cancelled = item.status === 'cancelled';
  if (!cancelled && !interval) return null;
  const privateEvent =
    item.visibility === 'private' || item.visibility === 'confidential';
  return {
    googleEventId: item.id,
    status: item.status ?? 'confirmed',
    ...(interval
      ? {
          startsAt: interval.startsAt,
          endsAt: interval.endsAt,
          allDay: interval.allDay,
        }
      : { allDay: false }),
    blocking: item.transparency !== 'transparent',
    privateEvent,
    displayTitle: privateEvent
      ? 'Ocupado no Google'
      : item.summary?.trim().slice(0, 256) || 'Ocupado no Google',
    platformEventId:
      item.extendedProperties?.private?.platformEventId ?? undefined,
    etag: item.etag ?? undefined,
    updatedAt: item.updated ? new Date(item.updated).toISOString() : undefined,
  };
}
