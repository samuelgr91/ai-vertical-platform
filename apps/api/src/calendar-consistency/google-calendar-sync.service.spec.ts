import { GoogleCalendarSyncService } from './google-calendar-sync.service';
import { createHash } from 'node:crypto';

const connection: any = {
  id: 'connection-a',
  tenantId: 'tenant-a',
  professionalId: 'pro-a',
  calendarId: 'cal-a',
};

const localEvent: any = {
  id: '11111111-1111-4111-8111-111111111111',
  tenantId: 'tenant-a',
  contactId: 'contact-a',
  professionalId: 'pro-a',
  startsAt: new Date('2026-08-10T13:00:00.000Z'),
  endsAt: new Date('2026-08-10T13:30:00.000Z'),
  status: 'scheduled',
  reservedUntil: null,
  version: 2,
  calendarSyncVersion: 1,
  calendarSyncedVersion: 1,
  calendarEventId: 'google-platform',
  metadata: {},
};

function setup() {
  const prisma: any = {
    event: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    googleCalendarRemoteEvent: {
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    calendarMutationAttempt: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    calendarSyncConflict: {
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    calendarPatientNotice: {
      upsert: jest.fn().mockResolvedValue({}),
    },
    eventReschedule: {
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    googleCalendarConnection: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation(async (work: any) => work(prisma));
  const calendar = { discoverConfiguredConnections: jest.fn() };
  const google = {};
  const authority = {
    lockAndAssertLocalIntervalAvailable: jest.fn().mockResolvedValue(undefined),
  };
  const config = { get: jest.fn((_key: string, fallback: string) => fallback) };
  return {
    prisma,
    authority,
    service: new GoogleCalendarSyncService(
      prisma,
      calendar as never,
      google as never,
      authority as never,
      config as never,
    ),
  };
}

describe('GoogleCalendarSyncService — authoritative provider changes', () => {
  it('fails closed before applying a page after losing the durable sync lease', async () => {
    const { prisma, service } = setup();
    prisma.googleCalendarConnection.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      (service as any).renewClaim({
        ...connection,
        syncClaimedBy: 'worker-a',
        syncLeaseExpiresAt: new Date(Date.now() + 60_000),
      }),
    ).rejects.toThrow('Google sync lease was lost');
  });

  it('projects a personal Google event as a read-only blocking row', async () => {
    const { prisma, service } = setup();
    await (service as any).applyPage(connection, [
      {
        googleEventId: 'personal-1',
        status: 'confirmed',
        startsAt: '2026-08-10T14:00:00.000Z',
        endsAt: '2026-08-10T15:00:00.000Z',
        allDay: false,
        blocking: true,
        privateEvent: true,
        displayTitle: 'Ocupado no Google',
      },
    ]);

    expect(prisma.googleCalendarRemoteEvent.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          source: 'EXTERNAL',
          blocking: true,
          privateEvent: true,
          displayTitle: 'Ocupado no Google',
        }),
      }),
    );
    expect(prisma.event.updateMany).not.toHaveBeenCalled();
  });

  it('moves the local appointment and records a structured patient notice', async () => {
    const { prisma, service } = setup();
    prisma.event.findMany.mockResolvedValue([localEvent]);
    await (service as any).applyPage(connection, [
      {
        googleEventId: 'google-platform',
        platformEventId: localEvent.id,
        status: 'confirmed',
        startsAt: '2026-08-11T16:00:00.000Z',
        endsAt: '2026-08-11T16:30:00.000Z',
        allDay: false,
        blocking: true,
        privateEvent: false,
        displayTitle: 'Consulta',
        updatedAt: '2026-08-01T12:00:00.000Z',
      },
    ]);

    expect(prisma.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          startsAt: new Date('2026-08-11T16:00:00.000Z'),
          endsAt: new Date('2026-08-11T16:30:00.000Z'),
          calendarSyncStatus: 'SYNCED',
        }),
      }),
    );
    expect(prisma.calendarPatientNotice.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          type: 'MANUAL_RESCHEDULE',
          reasonCode: 'GOOGLE_MANUAL_MOVE',
          previousStartsAt: localEvent.startsAt,
        }),
      }),
    );
  });

  it('cancels a manually deleted appointment and records unknown reason', async () => {
    const { prisma, service } = setup();
    prisma.event.findMany.mockResolvedValue([localEvent]);
    prisma.googleCalendarRemoteEvent.findMany.mockResolvedValue([
      { id: 'projection-1', googleEventId: 'google-platform' },
    ]);
    await (service as any).applyPage(connection, [
      {
        googleEventId: 'google-platform',
        status: 'cancelled',
        allDay: false,
        blocking: true,
        privateEvent: false,
        displayTitle: 'Consulta',
        updatedAt: '2026-08-01T12:00:00.000Z',
      },
    ]);

    expect(prisma.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'cancelled',
          metadata: expect.objectContaining({
            cancellationSource: 'google_manual',
            cancellationReason: 'not_provided',
          }),
        }),
      }),
    );
    expect(prisma.calendarPatientNotice.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          type: 'MANUAL_CANCELLATION',
          reasonCode: 'GOOGLE_MANUAL_DELETE_REASON_UNKNOWN',
        }),
      }),
    );
  });

  it('does not lose the local recovery point while compensation is pending', async () => {
    const { prisma, service } = setup();
    prisma.event.findMany.mockResolvedValue([localEvent]);
    prisma.calendarMutationAttempt.findMany.mockResolvedValue([
      {
        id: 'attempt-1',
        eventId: localEvent.id,
        rescheduleId: null,
        expectedVersion: localEvent.version,
        googleEventId: 'google-platform',
        status: 'COMPENSATION_PENDING',
        operation: 'UPDATE',
        reschedule: null,
      },
    ]);
    await (service as any).applyPage(connection, [
      {
        googleEventId: 'google-platform',
        status: 'confirmed',
        startsAt: '2026-08-12T13:00:00.000Z',
        endsAt: '2026-08-12T13:30:00.000Z',
        allDay: false,
        blocking: true,
        privateEvent: false,
        displayTitle: 'Consulta',
      },
    ]);

    expect(prisma.event.updateMany).toHaveBeenCalledWith({
      where: { id: localEvent.id, tenantId: connection.tenantId },
      data: {
        calendarSyncStatus: 'CONFLICT',
        calendarLastCheckedAt: expect.any(Date),
      },
    });
    expect(prisma.calendarMutationAttempt.updateMany).not.toHaveBeenCalled();
  });

  it('does not consume a provider move after losing the PostgreSQL version CAS', async () => {
    const { prisma, service } = setup();
    prisma.event.findMany.mockResolvedValue([localEvent]);
    prisma.event.updateMany.mockResolvedValue({ count: 0 });
    prisma.event.findFirst.mockResolvedValue({
      startsAt: localEvent.startsAt,
      endsAt: localEvent.endsAt,
      status: 'scheduled',
    });

    await expect(
      (service as any).applyPage(connection, [
        {
          googleEventId: 'google-platform',
          platformEventId: localEvent.id,
          status: 'confirmed',
          startsAt: '2026-08-11T16:00:00.000Z',
          endsAt: '2026-08-11T16:30:00.000Z',
          allDay: false,
          blocking: true,
          privateEvent: false,
          displayTitle: 'Consulta',
        },
      ]),
    ).rejects.toThrow('lost its local version CAS');
    expect(prisma.calendarPatientNotice.upsert).not.toHaveBeenCalled();
  });

  it('accepts only a push notification whose channel, resource and token all match', async () => {
    const { prisma, service } = setup();
    const tokenHash = createHash('sha256')
      .update('watch-token', 'utf8')
      .digest('hex');
    prisma.googleCalendarConnection.findFirst.mockResolvedValue({
      id: connection.id,
      watchTokenHash: tokenHash,
    });
    prisma.googleCalendarConnection.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      service.requestFromNotification({
        channelId: 'channel-1',
        resourceId: 'resource-1',
        tokenHash,
      }),
    ).resolves.toBe(true);
    expect(prisma.googleCalendarConnection.updateMany).toHaveBeenCalledWith({
      where: { id: connection.id, watchTokenHash: tokenHash },
      data: {
        lastNotificationAt: expect.any(Date),
        syncRequestedAt: expect.any(Date),
      },
    });

    prisma.googleCalendarConnection.updateMany.mockClear();
    await expect(
      service.requestFromNotification({
        channelId: 'channel-1',
        resourceId: 'resource-1',
        tokenHash: createHash('sha256').update('wrong').digest('hex'),
      }),
    ).resolves.toBe(false);
    expect(prisma.googleCalendarConnection.updateMany).not.toHaveBeenCalled();
  });
});
