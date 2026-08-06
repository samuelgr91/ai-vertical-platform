import { createHash } from 'node:crypto';
import { GoogleCalendarWatchService } from './google-calendar-watch.service';

function setup(webhookUrl = 'https://calendar.example.test/notifications') {
  const oldConnection = {
    id: 'connection-1',
    tenantId: 'tenant-1',
    professionalId: 'professional-1',
    calendarId: 'calendar-1',
    watchChannelId: 'old-channel',
    watchResourceId: 'old-resource',
  };
  const prisma = {
    googleCalendarConnection: {
      findMany: jest.fn().mockResolvedValue([oldConnection]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const calendar = {
    getGoogleTokensFor: jest.fn().mockResolvedValue({
      accessToken: 'access',
      refreshToken: 'refresh',
    }),
  };
  const google = {
    watchEvents: jest.fn().mockResolvedValue({
      resourceId: 'new-resource',
      expiresAt: new Date('2035-08-10T12:00:00.000Z'),
    }),
    stopWatch: jest.fn().mockResolvedValue(undefined),
  };
  const config = {
    get: jest.fn((key: string, fallback?: string) =>
      key === 'GOOGLE_CALENDAR_WEBHOOK_URL' ? webhookUrl : fallback,
    ),
  };
  return {
    prisma,
    google,
    service: new GoogleCalendarWatchService(
      prisma as never,
      calendar as never,
      google as never,
      config as never,
    ),
  };
}

describe('GoogleCalendarWatchService', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2035-08-05T12:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('persists only the token hash before retiring the previous channel', async () => {
    const { service, prisma, google } = setup();

    await expect(service.renewDue()).resolves.toBe(1);

    const watchInput = google.watchEvents.mock.calls[0][3];
    const update = prisma.googleCalendarConnection.updateMany.mock.calls[0][0];
    expect(watchInput.address).toBe(
      'https://calendar.example.test/notifications',
    );
    expect(watchInput.token).toHaveLength(43);
    expect(update.data.watchTokenHash).toBe(
      createHash('sha256').update(watchInput.token, 'utf8').digest('hex'),
    );
    expect(JSON.stringify(update)).not.toContain(watchInput.token);
    expect(google.stopWatch).toHaveBeenCalledWith(
      'access',
      'refresh',
      'old-channel',
      'old-resource',
    );
    const query = prisma.googleCalendarConnection.findMany.mock.calls[0][0];
    expect(query.where.OR).toContainEqual({
      watchRegisteredAt: { lt: new Date('2035-08-05T12:00:00.000Z') },
    });
  });

  it('refuses to register a non-HTTPS callback', async () => {
    const { service, prisma, google } = setup(
      'http://localhost/calendar/google/notifications',
    );

    await expect(service.renewDue()).resolves.toBe(0);
    expect(prisma.googleCalendarConnection.findMany).not.toHaveBeenCalled();
    expect(google.watchEvents).not.toHaveBeenCalled();
  });
});
