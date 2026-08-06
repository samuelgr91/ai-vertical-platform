import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import {
  CalendarCommandOperation,
  CalendarMutationAttemptStatus,
} from '../generated/prisma/enums';
import {
  CalendarEventRecord,
  CalendarMutationService,
} from './calendar-mutation.service';

const event: CalendarEventRecord = {
  id: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  contactId: '33333333-3333-4333-8333-333333333333',
  professionalId: '44444444-4444-4444-8444-444444444444',
  title: 'Consulta',
  type: 'consulta',
  startsAt: new Date('2026-08-10T13:00:00.000Z'),
  endsAt: new Date('2026-08-10T13:30:00.000Z'),
  status: 'reserved',
  reservedUntil: new Date('2030-01-01T00:00:00.000Z'),
  version: 1,
  calendarSyncVersion: 0,
  calendarSyncedVersion: 0,
  calendarEventId: null,
  metadata: {},
  contact: { id: 'contact', name: 'Maria', phone: null },
  professional: { name: 'Dr. Carlos' },
};

function remote(startsAt = event.startsAt, endsAt = event.endsAt!) {
  return {
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    status: 'confirmed',
    platformEventId: event.id,
  };
}

function setup() {
  const committed = { ...event, status: 'scheduled', version: 2 };
  const prisma: any = {
    calendarMutationAttempt: {
      findUnique: jest.fn().mockResolvedValue(null),
      findUniqueOrThrow: jest.fn(),
      create: jest.fn().mockResolvedValue({
        id: 'attempt-1',
        status: 'PREPARED',
      }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    event: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue(committed),
      findFirstOrThrow: jest.fn().mockResolvedValue(committed),
    },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation(async (work: any) => work(prisma));
  const calendar = {
    createGoogleEvent: jest.fn().mockResolvedValue({ googleEventId: 'g' }),
    updateGoogleEvent: jest.fn().mockResolvedValue(undefined),
    deleteGoogleEvent: jest.fn().mockResolvedValue(undefined),
    getGoogleEvent: jest.fn().mockResolvedValue(remote()),
  };
  const authority = {
    withAuthority: jest.fn(async (_input: unknown, work: any) =>
      work({ connected: true, calendarId: 'cal-a' }),
    ),
    assertIntervalAvailable: jest.fn().mockResolvedValue(undefined),
    lockAndAssertLocalIntervalAvailable: jest.fn().mockResolvedValue(undefined),
  };
  return {
    prisma,
    calendar,
    authority,
    service: new CalendarMutationService(
      prisma,
      calendar as never,
      authority as never,
    ),
  };
}

describe('CalendarMutationService — Google as source of truth', () => {
  it('returns confirmation only after Google write, read-back and local commit', async () => {
    const { prisma, calendar, service } = setup();
    const result = await service.confirmReservation(event);

    expect(result.status).toBe('scheduled');
    expect(calendar.createGoogleEvent).toHaveBeenCalledTimes(1);
    expect(calendar.getGoogleEvent).toHaveBeenCalled();
    expect(prisma.event.updateMany).toHaveBeenCalledTimes(1);
    expect(calendar.createGoogleEvent.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.event.updateMany.mock.invocationCallOrder[0],
    );
  });

  it('does not write Google when the live authority preflight is busy', async () => {
    const { authority, calendar, service } = setup();
    authority.assertIntervalAvailable.mockRejectedValueOnce(
      new ConflictException('busy'),
    );
    await expect(service.confirmReservation(event)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(calendar.createGoogleEvent).not.toHaveBeenCalled();
  });

  it('deletes the provider event when the PostgreSQL confirmation cannot commit', async () => {
    const { prisma, calendar, service } = setup();
    prisma.event.updateMany.mockResolvedValue({ count: 0 });
    calendar.getGoogleEvent
      .mockResolvedValueOnce(remote())
      .mockResolvedValueOnce(null);

    await expect(service.confirmReservation(event)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(calendar.deleteGoogleEvent).toHaveBeenCalledTimes(1);
    expect(prisma.calendarMutationAttempt.update).toHaveBeenLastCalledWith({
      where: { id: 'attempt-1' },
      data: expect.objectContaining({
        status: 'FAILED',
        lastErrorCode: 'GOOGLE_CREATE_COMPENSATED',
      }),
    });
  });

  it('preserves a durable compensation reference when provider cleanup fails', async () => {
    const { prisma, calendar, service } = setup();
    prisma.event.updateMany.mockResolvedValue({ count: 0 });
    calendar.deleteGoogleEvent.mockRejectedValue(new Error('Google down'));

    await expect(service.confirmReservation(event)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.calendarMutationAttempt.update).toHaveBeenLastCalledWith({
      where: { id: 'attempt-1' },
      data: expect.objectContaining({
        status: 'COMPENSATION_PENDING',
        lastErrorCode: 'GOOGLE_DELETE_COMPENSATION_PENDING',
        completedAt: null,
      }),
    });
  });

  it('restores the previous Google time if a local reschedule commit fails', async () => {
    const { prisma, calendar, service } = setup();
    const scheduled = { ...event, status: 'scheduled', calendarEventId: 'g-1' };
    const targetStart = new Date('2026-08-11T14:00:00.000Z');
    const targetEnd = new Date('2026-08-11T14:30:00.000Z');
    calendar.getGoogleEvent
      .mockResolvedValueOnce(remote(targetStart, targetEnd))
      .mockResolvedValueOnce(remote(event.startsAt, event.endsAt!));
    prisma.event.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.updateScheduled(scheduled, {
        startsAt: targetStart,
        endsAt: targetEnd,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(calendar.updateGoogleEvent).toHaveBeenCalledTimes(2);
    expect(calendar.updateGoogleEvent.mock.calls[1][2]).toEqual(
      expect.objectContaining({ startsAt: event.startsAt.toISOString() }),
    );
    expect(prisma.calendarMutationAttempt.update).toHaveBeenLastCalledWith({
      where: { id: 'attempt-1' },
      data: expect.objectContaining({
        status: 'FAILED',
        lastErrorCode: 'GOOGLE_UPDATE_COMPENSATED',
      }),
    });
  });

  it('fails closed on an ambiguous provider failure and schedules cleanup', async () => {
    const { prisma, calendar, service } = setup();
    calendar.createGoogleEvent.mockRejectedValue(new Error('connection reset'));
    calendar.getGoogleEvent.mockRejectedValue(new Error('provider unreadable'));
    calendar.deleteGoogleEvent.mockRejectedValue(
      new Error('provider unreadable'),
    );

    await expect(service.confirmReservation(event)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(prisma.calendarMutationAttempt.update).toHaveBeenLastCalledWith({
      where: { id: 'attempt-1' },
      data: expect.objectContaining({ status: 'COMPENSATION_PENDING' }),
    });
  });

  it('allows one new payload after a terminal compensated attempt using CAS', async () => {
    const { prisma, service } = setup();
    prisma.calendarMutationAttempt.findUnique.mockResolvedValue({
      id: 'attempt-1',
      requestHash: 'previous-request',
      status: CalendarMutationAttemptStatus.FAILED,
    });
    prisma.calendarMutationAttempt.updateMany.mockImplementation(
      async ({ data }: any) => {
        prisma.calendarMutationAttempt.findUniqueOrThrow.mockResolvedValue({
          id: 'attempt-1',
          requestHash: data.requestHash,
          status: data.status,
        });
        return { count: 1 };
      },
    );

    const target = {
      ...event,
      startsAt: new Date('2026-08-12T13:00:00.000Z'),
      endsAt: new Date('2026-08-12T13:30:00.000Z'),
    };
    const result = await (
      service as unknown as {
        prepareAttempt: (
          value: CalendarEventRecord,
          googleEventId: string,
          operation: CalendarCommandOperation,
        ) => Promise<{ status: CalendarMutationAttemptStatus }>;
      }
    ).prepareAttempt(target, 'google-event-1', CalendarCommandOperation.UPDATE);

    expect(result.status).toBe(CalendarMutationAttemptStatus.PREPARED);
    expect(prisma.calendarMutationAttempt.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: 'attempt-1',
        requestHash: 'previous-request',
        status: {
          in: [
            CalendarMutationAttemptStatus.FAILED,
            CalendarMutationAttemptStatus.CONFLICT,
          ],
        },
      }),
      data: expect.objectContaining({
        status: CalendarMutationAttemptStatus.PREPARED,
        googleEventId: 'google-event-1',
      }),
    });
  });

  it('rejects a different payload that loses the terminal-attempt CAS race', async () => {
    const { prisma, service } = setup();
    prisma.calendarMutationAttempt.findUnique.mockResolvedValue({
      id: 'attempt-1',
      requestHash: 'previous-request',
      status: CalendarMutationAttemptStatus.FAILED,
    });
    prisma.calendarMutationAttempt.updateMany.mockResolvedValue({ count: 0 });
    prisma.calendarMutationAttempt.findUniqueOrThrow.mockResolvedValue({
      id: 'attempt-1',
      requestHash: 'concurrent-winner',
      status: CalendarMutationAttemptStatus.PREPARED,
    });

    await expect(
      (
        service as unknown as {
          prepareAttempt: (
            value: CalendarEventRecord,
            googleEventId: string,
            operation: CalendarCommandOperation,
          ) => Promise<unknown>;
        }
      ).prepareAttempt(
        {
          ...event,
          startsAt: new Date('2026-08-13T13:00:00.000Z'),
          endsAt: new Date('2026-08-13T13:30:00.000Z'),
        },
        'google-event-1',
        CalendarCommandOperation.UPDATE,
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'CALENDAR_ATTEMPT_KEY_REUSED',
      }),
    });
    expect(prisma.calendarMutationAttempt.create).not.toHaveBeenCalled();
  });
});
