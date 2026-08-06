/**
 * Google Calendar authority with real PostgreSQL + Redis.
 *
 * The provider is an in-process deterministic fake: no Google, WhatsApp or
 * LLM call leaves the test process. PostgreSQL proves durable convergence and
 * Redis proves that live booking validation runs under the shared calendar
 * lock used by production replicas.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { CalendarAuthorityService } from '../src/calendar/calendar-authority.service';
import { CalendarScheduleLockService } from '../src/calendar/calendar-schedule-lock.service';
import type { CalendarService } from '../src/calendar/calendar.service';
import type {
  GoogleBusyInterval,
  GoogleEventChangesPage,
} from '../src/calendar/calendar.types';
import type { GoogleCalendarService } from '../src/calendar/google-calendar.service';
import { GoogleCalendarSyncService } from '../src/calendar-consistency/google-calendar-sync.service';
import { PrismaClient } from '../src/generated/prisma/client';
import type { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';

const DATABASE_URL = process.env.DATABASE_URL;

function config(): ConfigService {
  return {
    get: (key: string, fallback?: string) => process.env[key] ?? fallback,
  } as unknown as ConfigService;
}

describe('Google Calendar authority — real PostgreSQL and Redis', () => {
  let prisma: PrismaClient;
  let redis: RedisService;
  let authority: CalendarAuthorityService;
  let sync: GoogleCalendarSyncService;
  let queuedPages: Array<GoogleEventChangesPage | Error>;
  let liveBusy: GoogleBusyInterval[];

  let tenantId: string;
  let professionalId: string;
  let contactId: string;
  let eventId: string;
  let connectionId: string;

  const calendar = {
    discoverConfiguredConnections: jest.fn().mockResolvedValue(0),
    shouldMirrorToGoogle: jest.fn().mockResolvedValue(true),
    getGoogleTokensFor: jest.fn().mockResolvedValue({
      accessToken: 'fake-access',
      refreshToken: 'fake-refresh',
      calendarId: 'fake-calendar',
    }),
    getBusyIntervalsFor: jest.fn(() => Promise.resolve(liveBusy)),
    getConnectionFor: jest.fn(async () =>
      prisma.googleCalendarConnection.findUniqueOrThrow({
        where: { id: connectionId },
      }),
    ),
  } as unknown as CalendarService;

  const google = {
    listEventChanges: jest.fn(async () => {
      const page = queuedPages.shift();
      if (!page) throw new Error('Google fixture page not configured');
      if (page instanceof Error) throw page;
      return page;
    }),
  } as unknown as GoogleCalendarService;

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL required for Google authority integration');
    }
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DATABASE_URL }),
    });
    await prisma.$connect();
    redis = new RedisService(config());
    redis.onModuleInit();
    const scheduleLocks = new CalendarScheduleLockService(redis, config());
    authority = new CalendarAuthorityService(
      prisma as unknown as PrismaService,
      calendar,
      scheduleLocks,
    );
    sync = new GoogleCalendarSyncService(
      prisma as unknown as PrismaService,
      calendar,
      google,
      authority,
      config(),
    );
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await redis?.onModuleDestroy();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    queuedPages = [];
    liveBusy = [];
    const suffix = randomUUID().slice(0, 8);
    const tenant = await prisma.tenant.create({
      data: {
        name: `google-authority-${suffix}`,
        slug: `google-authority-${suffix}`,
        vertical: 'HEALTHCARE',
      },
    });
    tenantId = tenant.id;
    const contact = await prisma.contact.create({
      data: { tenantId, name: 'Paciente Google Authority' },
    });
    contactId = contact.id;
    const professional = await prisma.professional.create({
      data: { tenantId, name: 'Dr. Integração Google' },
    });
    professionalId = professional.id;
    const event = await prisma.event.create({
      data: {
        tenantId,
        contactId,
        professionalId,
        title: 'Consulta Google Authority',
        type: 'consulta',
        startsAt: new Date('2035-08-10T13:00:00.000Z'),
        endsAt: new Date('2035-08-10T13:30:00.000Z'),
        status: 'scheduled',
        calendarEventId: 'google-platform-event',
        calendarSyncStatus: 'SYNCED',
        calendarSyncVersion: 1,
        calendarSyncedVersion: 1,
      },
    });
    eventId = event.id;
    const connection = await prisma.googleCalendarConnection.create({
      data: {
        tenantId,
        professionalId,
        calendarId: 'fake-calendar',
        status: 'REQUIRES_FULL_SYNC',
        fullSyncRequired: true,
        syncRequestedAt: new Date(),
      },
    });
    connectionId = connection.id;
  });

  afterEach(async () => {
    if (tenantId) {
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
  });

  it('projects a private personal event and vetoes its interval live', async () => {
    const personalStart = '2035-08-10T14:00:00.000Z';
    const personalEnd = '2035-08-10T15:00:00.000Z';
    queuedPages.push({
      items: [
        {
          googleEventId: 'google-personal-private',
          status: 'confirmed',
          startsAt: personalStart,
          endsAt: personalEnd,
          allDay: false,
          blocking: true,
          privateEvent: true,
          displayTitle: 'Ocupado no Google',
        },
        {
          googleEventId: 'google-platform-event',
          platformEventId: eventId,
          status: 'confirmed',
          startsAt: '2035-08-10T13:00:00.000Z',
          endsAt: '2035-08-10T13:30:00.000Z',
          allDay: false,
          blocking: true,
          privateEvent: false,
          displayTitle: 'Consulta Google Authority',
        },
      ],
      nextSyncToken: 'sync-personal-1',
    });
    liveBusy = [
      {
        googleEventId: 'google-personal-private',
        startsAt: personalStart,
        endsAt: personalEnd,
      },
    ];

    await sync.syncOwnerNow(tenantId, professionalId);

    const projection = await prisma.googleCalendarRemoteEvent.findFirstOrThrow({
      where: { tenantId, googleEventId: 'google-personal-private' },
    });
    expect(projection).toMatchObject({
      source: 'EXTERNAL',
      blocking: true,
      privateEvent: true,
      displayTitle: 'Ocupado no Google',
    });
    await expect(
      authority.withAuthority(
        {
          tenantId,
          professionalId,
          startsAt: new Date(personalStart),
        },
        async () => {
          await authority.assertIntervalAvailable({
            tenantId,
            professionalId,
            startsAt: new Date(personalStart),
            endsAt: new Date(personalEnd),
          });
        },
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('accepts a manual Google move and persists a patient-facing fact', async () => {
    const movedStart = '2035-08-11T16:00:00.000Z';
    const movedEnd = '2035-08-11T16:30:00.000Z';
    queuedPages.push({
      items: [
        {
          googleEventId: 'google-platform-event',
          platformEventId: eventId,
          status: 'confirmed',
          startsAt: movedStart,
          endsAt: movedEnd,
          allDay: false,
          blocking: true,
          privateEvent: false,
          displayTitle: 'Consulta Google Authority',
          updatedAt: '2035-08-01T12:00:00.000Z',
        },
      ],
      nextSyncToken: 'sync-move-1',
    });

    await sync.syncOwnerNow(tenantId, professionalId);

    const [event, notice, connection] = await Promise.all([
      prisma.event.findUniqueOrThrow({ where: { id: eventId } }),
      prisma.calendarPatientNotice.findFirstOrThrow({
        where: { tenantId, eventId, type: 'MANUAL_RESCHEDULE' },
      }),
      prisma.googleCalendarConnection.findUniqueOrThrow({
        where: { id: connectionId },
      }),
    ]);
    expect(event.startsAt.toISOString()).toBe(movedStart);
    expect(event.endsAt?.toISOString()).toBe(movedEnd);
    expect(event.calendarSyncStatus).toBe('SYNCED');
    expect(event.version).toBe(2);
    expect(notice).toMatchObject({
      previousStartsAt: new Date('2035-08-10T13:00:00.000Z'),
      newStartsAt: new Date(movedStart),
      reasonCode: 'GOOGLE_MANUAL_MOVE',
    });
    expect(connection.syncToken).toBe('sync-move-1');
    expect(connection.status).toBe('ACTIVE');
  });

  it('cancels a manually deleted event and preserves the unknown reason', async () => {
    queuedPages.push({
      items: [
        {
          googleEventId: 'google-platform-event',
          platformEventId: eventId,
          status: 'cancelled',
          allDay: false,
          blocking: true,
          privateEvent: false,
          displayTitle: 'Consulta Google Authority',
          updatedAt: '2035-08-02T12:00:00.000Z',
        },
      ],
      nextSyncToken: 'sync-delete-1',
    });

    await sync.syncOwnerNow(tenantId, professionalId);

    const [event, notice] = await Promise.all([
      prisma.event.findUniqueOrThrow({ where: { id: eventId } }),
      prisma.calendarPatientNotice.findFirstOrThrow({
        where: { tenantId, eventId, type: 'MANUAL_CANCELLATION' },
      }),
    ]);
    expect(event.status).toBe('cancelled');
    expect(event.version).toBe(2);
    expect(event.metadata).toMatchObject({
      cancellationSource: 'google_manual',
      cancellationReason: 'not_provided',
    });
    expect(notice.reasonCode).toBe('GOOGLE_MANUAL_DELETE_REASON_UNKNOWN');
  });

  it('removes full-sync omissions after an incremental cursor reset', async () => {
    await prisma.googleCalendarConnection.update({
      where: { id: connectionId },
      data: {
        status: 'ACTIVE',
        fullSyncRequired: false,
        syncToken: 'expired-sync-token',
      },
    });
    await prisma.googleCalendarRemoteEvent.create({
      data: {
        connectionId,
        tenantId,
        professionalId,
        googleEventId: 'google-personal-deleted-before-reset',
        source: 'EXTERNAL',
        status: 'confirmed',
        startsAt: new Date('2035-08-12T13:00:00.000Z'),
        endsAt: new Date('2035-08-12T14:00:00.000Z'),
        blocking: true,
        displayTitle: 'Ocupado no Google',
      },
    });
    queuedPages.push(
      Object.assign(new Error('sync token expired'), { code: 410 }),
      {
        items: [],
        nextSyncToken: 'sync-after-full-reset',
      },
    );

    await sync.syncOwnerNow(tenantId, professionalId);

    const [projection, appointment, notice] = await Promise.all([
      prisma.googleCalendarRemoteEvent.findFirstOrThrow({
        where: {
          connectionId,
          googleEventId: 'google-personal-deleted-before-reset',
        },
      }),
      prisma.event.findUniqueOrThrow({ where: { id: eventId } }),
      prisma.calendarPatientNotice.findFirstOrThrow({
        where: { tenantId, eventId },
      }),
    ]);
    expect(projection.status).toBe('cancelled');
    expect(projection.deletedAt).toBeInstanceOf(Date);
    expect(appointment.status).toBe('cancelled');
    expect(notice).toMatchObject({
      type: 'MANUAL_CANCELLATION',
      reasonCode: 'GOOGLE_MANUAL_DELETE_REASON_UNKNOWN',
    });
    await expect(
      prisma.googleCalendarConnection.findUniqueOrThrow({
        where: { id: connectionId },
        select: { syncToken: true, status: true },
      }),
    ).resolves.toMatchObject({
      syncToken: 'sync-after-full-reset',
      status: 'ACTIVE',
    });
  });
});
