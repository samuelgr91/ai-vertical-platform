import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { CalendarAuthorityService } from './calendar-authority.service';

const startsAt = new Date('2026-08-10T13:00:00.000Z');
const endsAt = new Date('2026-08-10T13:30:00.000Z');

function setup() {
  const prisma = {
    event: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const calendar = {
    shouldMirrorToGoogle: jest.fn().mockResolvedValue(true),
    getConnectionFor: jest.fn().mockResolvedValue({ calendarId: 'cal-a' }),
    getBusyIntervalsFor: jest.fn().mockResolvedValue([]),
  };
  const locks = {
    withLock: jest.fn(async (_input: unknown, work: () => Promise<unknown>) =>
      work(),
    ),
  };
  return {
    prisma,
    calendar,
    locks,
    service: new CalendarAuthorityService(
      prisma as never,
      calendar as never,
      locks as never,
    ),
  };
}

describe('CalendarAuthorityService', () => {
  it('lets an opaque personal Google event veto the interval', async () => {
    const { calendar, service } = setup();
    calendar.getBusyIntervalsFor.mockResolvedValue([
      {
        googleEventId: 'personal-event',
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
      },
    ]);
    await expect(
      service.assertIntervalAvailable({
        tenantId: 'tenant-a',
        professionalId: 'pro-a',
        startsAt,
        endsAt,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('fails closed when a live Google read cannot be completed', async () => {
    const { calendar, service } = setup();
    calendar.getBusyIntervalsFor.mockRejectedValue(new Error('provider down'));
    await expect(
      service.assertIntervalAvailable({
        tenantId: 'tenant-a',
        professionalId: 'pro-a',
        startsAt,
        endsAt,
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('ignores expired holds but rejects an active local overlap', async () => {
    const { prisma, service } = setup();
    prisma.event.findMany.mockResolvedValueOnce([
      {
        status: 'reserved',
        reservedUntil: new Date(Date.now() - 1_000),
        startsAt,
        endsAt,
      },
    ]);
    await expect(
      service.assertIntervalAvailable({
        tenantId: 'tenant-a',
        professionalId: 'pro-a',
        startsAt,
        endsAt,
      }),
    ).resolves.toBeUndefined();

    prisma.event.findMany.mockResolvedValueOnce([
      {
        status: 'scheduled',
        reservedUntil: null,
        startsAt,
        endsAt,
      },
    ]);
    await expect(
      service.assertIntervalAvailable({
        tenantId: 'tenant-a',
        professionalId: 'pro-a',
        startsAt,
        endsAt,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('does not execute connected work before the Redis lock is acquired', async () => {
    const { locks, service } = setup();
    const work = jest.fn().mockResolvedValue('done');
    await expect(
      service.withAuthority(
        { tenantId: 'tenant-a', professionalId: 'pro-a', startsAt },
        work,
      ),
    ).resolves.toBe('done');
    expect(locks.withLock).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledWith({ connected: true, calendarId: 'cal-a' });
  });
});
