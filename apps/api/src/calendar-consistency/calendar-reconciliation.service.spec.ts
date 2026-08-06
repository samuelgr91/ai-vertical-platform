import { ConfigService } from '@nestjs/config';
import {
  CalendarConflictType,
  CalendarSyncStatus,
} from '../generated/prisma/enums';
import { CalendarReconciliationService } from './calendar-reconciliation.service';

const TENANT = '00000000-0000-0000-0000-000000000001';
const EVENT = '11111111-1111-1111-1111-111111111111';
const PROFESSIONAL = '22222222-2222-2222-2222-222222222222';
const LOCAL_START = new Date('2035-07-16T13:00:00.000Z');

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: EVENT,
    tenantId: TENANT,
    professionalId: PROFESSIONAL,
    contactId: '33333333-3333-3333-3333-333333333333',
    startsAt: LOCAL_START,
    endsAt: new Date('2035-07-16T13:45:00.000Z'),
    calendarEventId: 'google-1',
    calendarSyncVersion: 3,
    calendarSyncedVersion: 3,
    version: 2,
    metadata: {},
    ...overrides,
  };
}

function harness() {
  const tx = {
    event: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValueOnce({
        id: EVENT,
        startsAt: LOCAL_START,
        endsAt: new Date('2035-07-16T13:45:00.000Z'),
        contactId: '33333333-3333-3333-3333-333333333333',
        professionalId: PROFESSIONAL,
        calendarSyncVersion: 3,
        calendarSyncedVersion: 3,
        version: 2,
      }),
    },
    calendarSyncConflict: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    calendarPatientNotice: {
      upsert: jest.fn().mockResolvedValue({}),
    },
    eventReschedule: {
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const prisma = {
    event: {
      findMany: jest.fn().mockResolvedValue([candidate()]),
    },
    $transaction: jest.fn(async (callback: (client: any) => unknown) =>
      callback(tx),
    ),
  };
  const calendar = {
    getGoogleEvent: jest.fn(),
  };
  const conflicts = {
    record: jest.fn().mockResolvedValue(undefined),
    resolveOpen: jest.fn().mockResolvedValue(undefined),
  };
  const config = {
    get: jest.fn((_name: string, fallback: string) => fallback),
  };
  const authority = {
    lockAndAssertLocalIntervalAvailable: jest.fn().mockResolvedValue(undefined),
  };
  const service = new CalendarReconciliationService(
    prisma as any,
    calendar as any,
    conflicts as any,
    authority as any,
    config as unknown as ConfigService,
  );
  return { service, prisma, tx, calendar, conflicts, authority };
}

describe('CalendarReconciliationService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('accepts a confirmed manual deletion and stores a patient notice', async () => {
    const { service, tx, calendar, conflicts } = harness();
    calendar.getGoogleEvent.mockResolvedValue(null);

    await service.reconcileTenantEvents(TENANT, [EVENT]);

    expect(tx.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: TENANT,
          status: 'scheduled',
          calendarSyncVersion: 3,
        }),
        data: expect.objectContaining({
          status: 'cancelled',
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          version: { increment: 1 },
        }),
      }),
    );
    expect(tx.calendarPatientNotice.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          type: 'MANUAL_CANCELLATION',
          reasonCode: 'GOOGLE_MANUAL_DELETE_REASON_UNKNOWN',
        }),
      }),
    );
    expect(conflicts.record).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CalendarConflictType.REMOTE_MISSING,
        localStartsAt: LOCAL_START,
        resolution: 'accepted_remote_change',
      }),
      tx,
    );
  });

  it('converges a non-conflicting manual time move and preserves duration', async () => {
    const { service, tx, calendar, conflicts } = harness();
    const remoteStart = new Date('2035-07-16T15:00:00.000Z');
    calendar.getGoogleEvent.mockResolvedValue({
      startsAt: remoteStart.toISOString(),
      endsAt: new Date('2035-07-16T15:45:00.000Z').toISOString(),
      status: 'confirmed',
    });

    await service.reconcileTenantEvents(TENANT, [EVENT]);

    expect(tx.event.updateMany).toHaveBeenCalledWith({
      where: {
        id: EVENT,
        tenantId: TENANT,
        status: 'scheduled',
        calendarSyncStatus: CalendarSyncStatus.SYNCED,
        calendarSyncVersion: 3,
        startsAt: LOCAL_START,
        version: 2,
      },
      data: expect.objectContaining({
        startsAt: remoteStart,
        endsAt: new Date('2035-07-16T15:45:00.000Z'),
        calendarSyncVersion: 4,
        calendarSyncedVersion: 4,
        calendarSyncStatus: CalendarSyncStatus.SYNCED,
      }),
    });
    expect(conflicts.record).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CalendarConflictType.REMOTE_TIME_CHANGED,
        resolution: 'accepted_remote_change',
      }),
      tx,
    );
    expect(tx.calendarPatientNotice.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          type: 'MANUAL_RESCHEDULE',
          previousStartsAt: LOCAL_START,
          newStartsAt: remoteStart,
        }),
      }),
    );
  });

  it('records a slot collision but still accepts the authoritative Google time', async () => {
    const { service, tx, calendar, conflicts, authority } = harness();
    const remoteStart = new Date('2035-07-16T15:00:00.000Z');
    calendar.getGoogleEvent.mockResolvedValue({
      startsAt: remoteStart.toISOString(),
      endsAt: new Date('2035-07-16T15:45:00.000Z').toISOString(),
      status: 'confirmed',
    });
    authority.lockAndAssertLocalIntervalAvailable.mockRejectedValue(
      new Error('local collision'),
    );

    await service.reconcileTenantEvents(TENANT, [EVENT]);

    expect(tx.event.updateMany).toHaveBeenCalledWith({
      where: {
        id: EVENT,
        tenantId: TENANT,
        status: 'scheduled',
        calendarSyncStatus: CalendarSyncStatus.SYNCED,
        calendarSyncVersion: 3,
        startsAt: LOCAL_START,
        version: 2,
      },
      data: expect.objectContaining({
        startsAt: remoteStart,
        calendarSyncStatus: CalendarSyncStatus.CONFLICT,
      }),
    });
    expect(conflicts.record).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CalendarConflictType.SLOT_COLLISION,
        remoteStartsAt: remoteStart,
      }),
      tx,
    );
  });

  it('discards a remote move when a newer local generation wins the CAS', async () => {
    const { service, tx, calendar, conflicts } = harness();
    const remoteStart = new Date('2035-07-16T15:00:00.000Z');
    calendar.getGoogleEvent.mockResolvedValue({
      startsAt: remoteStart.toISOString(),
      endsAt: new Date('2035-07-16T15:45:00.000Z').toISOString(),
      status: 'confirmed',
    });
    tx.event.updateMany.mockResolvedValueOnce({ count: 0 });

    await service.reconcileTenantEvents(TENANT, [EVENT]);

    expect(tx.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: EVENT,
          calendarSyncVersion: 3,
          startsAt: LOCAL_START,
          version: 2,
        }),
      }),
    );
    expect(conflicts.record).not.toHaveBeenCalled();
    expect(tx.calendarSyncConflict.updateMany).not.toHaveBeenCalled();
  });

  it('does not record a stale collision when a newer local generation wins the CAS', async () => {
    const { service, tx, calendar, conflicts, authority } = harness();
    const remoteStart = new Date('2035-07-16T15:00:00.000Z');
    calendar.getGoogleEvent.mockResolvedValue({
      startsAt: remoteStart.toISOString(),
      endsAt: new Date('2035-07-16T15:45:00.000Z').toISOString(),
      status: 'confirmed',
    });
    authority.lockAndAssertLocalIntervalAvailable.mockRejectedValue(
      new Error('local collision'),
    );
    tx.event.updateMany.mockResolvedValueOnce({ count: 0 });

    await service.reconcileTenantEvents(TENANT, [EVENT]);

    expect(conflicts.record).not.toHaveBeenCalled();
  });

  it('defers transient provider failure without mutating PostgreSQL', async () => {
    const { service, prisma, calendar } = harness();
    calendar.getGoogleEvent.mockRejectedValue({
      name: 'GaxiosError',
      response: { status: 503 },
    });

    await service.reconcileTenantEvents(TENANT, [EVENT]);

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('always scopes on-demand reconciliation by tenant and selected event ids', async () => {
    const { service, prisma, calendar } = harness();
    calendar.getGoogleEvent.mockResolvedValue({
      startsAt: LOCAL_START.toISOString(),
      status: 'confirmed',
    });

    await service.reconcileTenantEvents(TENANT, [EVENT]);

    expect(prisma.event.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: TENANT,
          id: { in: [EVENT] },
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
        }),
      }),
    );
  });
});
