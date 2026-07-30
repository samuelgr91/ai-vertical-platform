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
    startsAt: LOCAL_START,
    endsAt: new Date('2035-07-16T13:45:00.000Z'),
    calendarEventId: 'google-1',
    calendarSyncVersion: 3,
    ...overrides,
  };
}

function harness() {
  const tx = {
    event: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest
        .fn()
        .mockResolvedValueOnce({
          id: EVENT,
          startsAt: LOCAL_START,
          endsAt: new Date('2035-07-16T13:45:00.000Z'),
          professionalId: PROFESSIONAL,
          calendarSyncVersion: 3,
        })
        .mockResolvedValueOnce(null),
    },
    calendarSyncConflict: {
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
  const service = new CalendarReconciliationService(
    prisma as any,
    calendar as any,
    conflicts as any,
    config as unknown as ConfigService,
  );
  return { service, prisma, tx, calendar, conflicts };
}

describe('CalendarReconciliationService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('detects a manual deletion without cancelling or freeing the local appointment', async () => {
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
          calendarSyncStatus: CalendarSyncStatus.CONFLICT,
        }),
      }),
    );
    expect(conflicts.record).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CalendarConflictType.REMOTE_MISSING,
        localStartsAt: LOCAL_START,
      }),
      tx,
    );
  });

  it('converges a non-conflicting manual time move and preserves duration', async () => {
    const { service, tx, calendar, conflicts } = harness();
    const remoteStart = new Date('2035-07-16T15:00:00.000Z');
    calendar.getGoogleEvent.mockResolvedValue({
      startsAt: remoteStart.toISOString(),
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
  });

  it('records a slot collision and keeps the original local time', async () => {
    const { service, tx, calendar, conflicts } = harness();
    const remoteStart = new Date('2035-07-16T15:00:00.000Z');
    calendar.getGoogleEvent.mockResolvedValue({
      startsAt: remoteStart.toISOString(),
      status: 'confirmed',
    });
    tx.event.findFirst
      .mockReset()
      .mockResolvedValueOnce({
        id: EVENT,
        startsAt: LOCAL_START,
        endsAt: new Date('2035-07-16T13:45:00.000Z'),
        professionalId: PROFESSIONAL,
        calendarSyncVersion: 3,
      })
      .mockResolvedValueOnce({ id: 'competing-event' });

    await service.reconcileTenantEvents(TENANT, [EVENT]);

    expect(tx.event.updateMany).toHaveBeenCalledWith({
      where: {
        id: EVENT,
        tenantId: TENANT,
        status: 'scheduled',
        calendarSyncStatus: CalendarSyncStatus.SYNCED,
        calendarSyncVersion: 3,
        startsAt: LOCAL_START,
      },
      data: expect.objectContaining({
        calendarSyncStatus: CalendarSyncStatus.CONFLICT,
      }),
    });
    expect(tx.event.updateMany.mock.calls[0][0].data.startsAt).toBeUndefined();
    expect(conflicts.record).toHaveBeenCalledWith(
      expect.objectContaining({
        type: CalendarConflictType.SLOT_COLLISION,
        competingEventId: 'competing-event',
      }),
      tx,
    );
  });

  it('discards a remote move when a newer local generation wins the CAS', async () => {
    const { service, tx, calendar, conflicts } = harness();
    const remoteStart = new Date('2035-07-16T15:00:00.000Z');
    calendar.getGoogleEvent.mockResolvedValue({
      startsAt: remoteStart.toISOString(),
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
        }),
      }),
    );
    expect(conflicts.record).not.toHaveBeenCalled();
    expect(tx.calendarSyncConflict.updateMany).not.toHaveBeenCalled();
  });

  it('does not record a stale collision when a newer local generation wins the CAS', async () => {
    const { service, tx, calendar, conflicts } = harness();
    const remoteStart = new Date('2035-07-16T15:00:00.000Z');
    calendar.getGoogleEvent.mockResolvedValue({
      startsAt: remoteStart.toISOString(),
      status: 'confirmed',
    });
    tx.event.findFirst
      .mockReset()
      .mockResolvedValueOnce({
        id: EVENT,
        startsAt: LOCAL_START,
        endsAt: new Date('2035-07-16T13:45:00.000Z'),
        professionalId: PROFESSIONAL,
        calendarSyncVersion: 3,
      })
      .mockResolvedValueOnce({ id: 'competing-event' });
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
