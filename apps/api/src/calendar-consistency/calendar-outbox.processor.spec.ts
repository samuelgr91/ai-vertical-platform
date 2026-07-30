import { ConfigService } from '@nestjs/config';
import { GoogleCalendarSyncError } from '../calendar/calendar.service';
import { CalendarOutboxCommand } from '../generated/prisma/client';
import {
  CalendarCommandOperation,
  CalendarOutboxStatus,
  CalendarSyncStatus,
} from '../generated/prisma/enums';
import { CalendarOutboxProcessor } from './calendar-outbox.processor';

const TENANT = '00000000-0000-0000-0000-000000000001';
const EVENT = '11111111-1111-1111-1111-111111111111';

function command(
  overrides: Partial<CalendarOutboxCommand> = {},
): CalendarOutboxCommand {
  return {
    id: '22222222-2222-2222-2222-222222222222',
    tenantId: TENANT,
    eventId: EVENT,
    operation: CalendarCommandOperation.CREATE,
    aggregateVersion: 1,
    idempotencyKey: `calendar:${EVENT}:v1:create`,
    status: CalendarOutboxStatus.PROCESSING,
    attemptCount: 1,
    availableAt: new Date(),
    claimedAt: new Date(),
    leaseExpiresAt: new Date(Date.now() + 60_000),
    claimedBy: 'claim-owner',
    completedAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: EVENT,
    tenantId: TENANT,
    title: 'Consulta',
    startsAt: new Date('2035-07-16T13:00:00.000Z'),
    endsAt: new Date('2035-07-16T13:30:00.000Z'),
    status: 'scheduled',
    professionalId: '33333333-3333-3333-3333-333333333333',
    contact: { name: 'Maria' },
    metadata: {},
    calendarSyncVersion: 1,
    calendarSyncedVersion: 0,
    calendarEventId: null,
    calendarEventLink: null,
    ...overrides,
  };
}

function harness(options: { leaseOwned?: boolean } = {}) {
  const tx = {
    calendarOutboxCommand: {
      updateMany: jest
        .fn()
        .mockResolvedValue({ count: options.leaseOwned === false ? 0 : 1 }),
    },
    event: {
      findFirst: jest.fn().mockResolvedValue({
        status: 'scheduled',
        metadata: {},
        calendarSyncVersion: 1,
        calendarSyncedVersion: 0,
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    calendarSyncConflict: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const prisma = {
    event: { findFirst: jest.fn().mockResolvedValue(event()) },
    $transaction: jest.fn(async (callback: (client: any) => unknown) =>
      callback(tx),
    ),
    $queryRaw: jest.fn(),
  };
  const calendar = {
    createGoogleEvent: jest.fn().mockResolvedValue({
      googleEventId: 'aivp11111111111111111111111111111111',
      htmlLink: 'https://calendar.example/event',
    }),
    updateGoogleEvent: jest.fn().mockResolvedValue(undefined),
    deleteGoogleEvent: jest.fn().mockResolvedValue(undefined),
  };
  const conflicts = {
    record: jest.fn().mockResolvedValue(undefined),
    resolveOpen: jest.fn().mockResolvedValue(undefined),
  };
  const config = {
    get: jest.fn((_name: string, fallback: string) => fallback),
  };
  const processor = new CalendarOutboxProcessor(
    prisma as any,
    calendar as any,
    conflicts as any,
    config as unknown as ConfigService,
  );
  return { processor, prisma, tx, calendar, conflicts };
}

describe('CalendarOutboxProcessor', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses a deterministic Google id and advances the matching generation once', async () => {
    const { processor, tx, calendar, conflicts } = harness();
    await processor.processClaimed(command());

    expect(calendar.createGoogleEvent).toHaveBeenCalledWith(
      TENANT,
      expect.objectContaining({
        externalId: 'aivp11111111111111111111111111111111',
        startsAt: '2035-07-16T13:00:00.000Z',
        durationMins: 30,
      }),
      '33333333-3333-3333-3333-333333333333',
    );
    expect(tx.calendarOutboxCommand.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: CalendarOutboxStatus.COMPLETED,
        }),
      }),
    );
    expect(tx.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: EVENT,
          tenantId: TENANT,
          calendarSyncVersion: 1,
        }),
        data: expect.objectContaining({
          calendarSyncedVersion: 1,
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarEventId: 'aivp11111111111111111111111111111111',
        }),
      }),
    );
    expect(conflicts.resolveOpen).toHaveBeenCalledWith(TENANT, EVENT, tx);
  });

  it('keeps a transient failure durable as RETRY without claiming success', async () => {
    const { processor, tx, calendar } = harness();
    calendar.createGoogleEvent.mockRejectedValue({
      name: 'GaxiosError',
      response: { status: 503 },
    });

    await processor.processClaimed(command());

    expect(tx.calendarOutboxCommand.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: CalendarOutboxStatus.RETRY,
          lastErrorMessage: 'Calendar command scheduled for retry',
        }),
      }),
    );
    expect(tx.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { calendarSyncStatus: CalendarSyncStatus.RETRY_PENDING },
      }),
    );
  });

  it('exposes an exhausted provider failure without losing the Event reference', async () => {
    const { processor, tx, calendar } = harness();
    calendar.createGoogleEvent.mockRejectedValue({
      name: 'GaxiosError',
      response: { status: 503 },
    });

    await processor.processClaimed(command({ attemptCount: 8 }));

    expect(tx.calendarOutboxCommand.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: '22222222-2222-2222-2222-222222222222',
          tenantId: TENANT,
          claimedBy: 'claim-owner',
        }),
        data: expect.objectContaining({
          status: CalendarOutboxStatus.FAILED,
          lastErrorMessage: 'Calendar command exhausted its retry budget',
        }),
      }),
    );
    expect(tx.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: EVENT,
          tenantId: TENANT,
          calendarSyncVersion: 1,
        }),
        data: { calendarSyncStatus: CalendarSyncStatus.FAILED },
      }),
    );
  });

  it('settles equivalent later deletes after the final retry fails', async () => {
    const { processor, prisma, tx, calendar } = harness();
    prisma.event.findFirst.mockResolvedValue(
      event({ status: 'cancelled', calendarSyncVersion: 4 }),
    );
    tx.event.findFirst.mockResolvedValue({ calendarSyncVersion: 4 });
    calendar.deleteGoogleEvent.mockRejectedValue({
      name: 'GaxiosError',
      response: { status: 503 },
    });

    await processor.processClaimed(
      command({
        operation: CalendarCommandOperation.DELETE,
        aggregateVersion: 2,
        attemptCount: 8,
      }),
    );

    expect(tx.calendarOutboxCommand.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: TENANT,
          eventId: EVENT,
          aggregateVersion: { gt: 2, lte: 4 },
          status: {
            in: [CalendarOutboxStatus.PENDING, CalendarOutboxStatus.RETRY],
          },
        }),
        data: expect.objectContaining({
          status: CalendarOutboxStatus.FAILED,
          lastErrorMessage:
            'Equivalent Calendar delete exhausted its retry budget',
        }),
      }),
    );
    expect(tx.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ calendarSyncVersion: 4 }),
        data: { calendarSyncStatus: CalendarSyncStatus.FAILED },
      }),
    );
  });

  it('turns a missing UPDATE target into an explicit conflict', async () => {
    const { processor, tx, calendar, conflicts } = harness();
    calendar.updateGoogleEvent.mockRejectedValue(
      new GoogleCalendarSyncError('update', 'not found', 404, false),
    );

    await processor.processClaimed(
      command({ operation: CalendarCommandOperation.UPDATE }),
    );

    expect(tx.calendarOutboxCommand.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: CalendarOutboxStatus.CONFLICT,
          lastErrorCode: 'REMOTE_MISSING',
        }),
      }),
    );
    expect(tx.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          calendarSyncStatus: CalendarSyncStatus.CONFLICT,
        }),
      }),
    );
    expect(conflicts.record).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        eventId: EVENT,
        type: 'REMOTE_MISSING',
      }),
      tx,
    );
  });

  it('discards a successful provider result when the database lease was lost', async () => {
    const { processor, tx, calendar, conflicts } = harness({
      leaseOwned: false,
    });
    await processor.processClaimed(command());

    expect(calendar.createGoogleEvent).toHaveBeenCalledTimes(1);
    expect(tx.event.findFirst).not.toHaveBeenCalled();
    expect(tx.event.updateMany).not.toHaveBeenCalled();
    expect(conflicts.resolveOpen).not.toHaveBeenCalled();
  });

  it('does not overwrite a newer Event generation after provider success', async () => {
    const { processor, tx, conflicts } = harness();
    tx.event.updateMany.mockResolvedValueOnce({ count: 0 });

    await processor.processClaimed(command());

    expect(tx.calendarOutboxCommand.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: CalendarOutboxStatus.COMPLETED,
        }),
      }),
    );
    expect(tx.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: EVENT,
          tenantId: TENANT,
          calendarSyncVersion: 1,
        },
      }),
    );
    expect(conflicts.resolveOpen).not.toHaveBeenCalled();
  });

  it('does not recreate a cancelled event; the ordered DELETE generation handles it', async () => {
    const { processor, prisma, calendar, tx } = harness();
    prisma.event.findFirst.mockResolvedValue(event({ status: 'cancelled' }));

    await processor.processClaimed(command());

    expect(calendar.createGoogleEvent).not.toHaveBeenCalled();
    expect(tx.calendarOutboxCommand.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: CalendarOutboxStatus.COMPLETED,
        }),
      }),
    );
  });
});
