import { Test, TestingModule } from '@nestjs/testing';
import { EventsService } from './events.service';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarService } from '../calendar/calendar.service';
import { CalendarAuthorityService } from '../calendar/calendar-authority.service';
import { CalendarMutationService } from '../calendar/calendar-mutation.service';
import { CalendarReconciliationService } from '../calendar-consistency/calendar-reconciliation.service';
import { GoogleCalendarSyncService } from '../calendar-consistency/google-calendar-sync.service';

// Default schedule: 08:00–12:00 + 13:00–18:00 BRT (1h lunch break), 30-min steps.
// = 11:00–15:00 UTC + 16:00–21:00 UTC. Total slots/day = 4*2 + 5*2 = 18.
const SLOTS_PER_DAY_30M = 18;

const ALL_SLOTS_2026_07_15 = Array.from(
  { length: SLOTS_PER_DAY_30M },
  (_, i) => {
    // First 8 slots: 11:00..14:30 UTC (morning). Next 10: 16:00..20:30 UTC (afternoon).
    const minutesFromMorningStart = i < 8 ? i * 30 : 5 * 60 + (i - 8) * 30; // skip 15:00–16:00 UTC lunch
    const hour = 11 + Math.floor(minutesFromMorningStart / 60);
    const min = minutesFromMorningStart % 60;
    return `2026-07-15T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00.000Z`;
  },
);

function makePrismaMock() {
  return {
    event: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    eventReschedule: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    professional: {
      // loadProfessionalSchedule looks up working hours; default-shape returns falsy
      // workingHours so DEFAULT_WORKING_HOURS kicks in (08:00–18:00 BRT, 30-min slots).
      findFirst: jest
        .fn()
        .mockResolvedValue({ workingHours: null, slotDurationMins: 30 }),
    },
  };
}

function makeCalendarMock(
  opts: {
    provider?: 'internal' | 'google';
    profHasGcal?: boolean;
    gcalSlots?: string[] | Error;
    mirrorError?: Error;
  } = {},
) {
  const mock = {
    getProvider: jest.fn().mockResolvedValue(opts.provider ?? 'internal'),
    professionalHasGoogleCalendar: jest
      .fn()
      .mockResolvedValue(opts.profHasGcal ?? false),
    shouldMirrorToGoogle: opts.mirrorError
      ? jest.fn().mockRejectedValue(opts.mirrorError)
      : jest
          .fn()
          .mockResolvedValue(
            (opts.provider ?? 'internal') === 'google' ||
              (opts.profHasGcal ?? false),
          ),
    getAvailableSlotsFor: jest.fn(),
  };
  if (opts.gcalSlots !== undefined) {
    if (opts.gcalSlots instanceof Error) {
      mock.getAvailableSlotsFor.mockRejectedValue(opts.gcalSlots);
    } else {
      mock.getAvailableSlotsFor.mockResolvedValue(opts.gcalSlots);
    }
  }
  return mock;
}

async function build(
  prisma: any,
  calendar: any,
  reconciliation: any = {
    reconcileTenantEvents: jest.fn().mockResolvedValue(undefined),
  },
  authority: any = {
    withAuthority: jest.fn(async (_input: unknown, work: any) =>
      work({ connected: false }),
    ),
    assertIntervalAvailable: jest.fn().mockResolvedValue(undefined),
    lockAndAssertLocalIntervalAvailable: jest.fn().mockResolvedValue(undefined),
  },
  mutations: any = {
    verifyScheduled: jest.fn(async (event: any) => event),
    confirmReservation: jest.fn(async (event: any) => ({
      ...event,
      status: 'scheduled',
      reservedUntil: null,
      version: (event.version ?? 1) + 1,
    })),
    cancelScheduled: jest.fn(async (event: any) => ({
      ...event,
      status: 'cancelled',
      version: (event.version ?? 1) + 1,
    })),
    updateScheduled: jest.fn(async (event: any, patch: any) => ({
      ...event,
      ...patch,
      version: (event.version ?? 1) + 1,
    })),
  },
  googleSync: any = {
    syncOwnerNow: jest.fn().mockResolvedValue(undefined),
  },
): Promise<EventsService> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      EventsService,
      { provide: PrismaService, useValue: prisma },
      { provide: CalendarService, useValue: calendar },
      { provide: CalendarAuthorityService, useValue: authority },
      { provide: CalendarMutationService, useValue: mutations },
      {
        provide: CalendarReconciliationService,
        useValue: reconciliation,
      },
      { provide: GoogleCalendarSyncService, useValue: googleSync },
    ],
  }).compile();
  return moduleRef.get(EventsService);
}

describe('EventsService.getAvailableSlots', () => {
  const tenantId = '00000000-0000-0000-0000-000000000000';
  const proId = '11111111-1111-1111-1111-111111111111';

  // Pin "now" so today-vs-future tests are deterministic.
  // 2026-07-15 14:00 UTC == 2026-07-15 11:00 BRT.
  const FAKE_NOW_ISO = '2026-07-15T14:00:00.000Z';
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(FAKE_NOW_ISO));
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('past-time filtering', () => {
    it('filters out slots that have already started when querying today', async () => {
      const svc = await build(makePrismaMock(), makeCalendarMock());
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-15', proId);

      // Now = 14:00 UTC + 5min lead → 14:05; first remaining slot starts at 14:30 UTC.
      expect(slots).not.toContain('2026-07-15T11:00:00.000Z');
      expect(slots).not.toContain('2026-07-15T13:30:00.000Z');
      expect(slots).not.toContain('2026-07-15T14:00:00.000Z');
      expect(slots[0]).toBe('2026-07-15T14:30:00.000Z');
    });

    it('returns all slots for a future date (no past filter applies)', async () => {
      const svc = await build(makePrismaMock(), makeCalendarMock());
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-16', proId);
      expect(slots).toHaveLength(SLOTS_PER_DAY_30M);
      expect(slots[0]).toBe('2026-07-16T11:00:00.000Z'); // 08:00 BRT
      expect(slots[slots.length - 1]).toBe('2026-07-16T20:30:00.000Z'); // 17:30 BRT
      // Lunch gap must NOT appear in the list.
      expect(slots).not.toContain('2026-07-16T15:00:00.000Z'); // 12:00 BRT (lunch)
      expect(slots).not.toContain('2026-07-16T15:30:00.000Z'); // 12:30 BRT (lunch)
    });

    it('returns all 18 slots when "now" is before business hours start', async () => {
      jest.setSystemTime(new Date('2026-07-15T05:00:00.000Z')); // 02:00 BRT
      const svc = await build(makePrismaMock(), makeCalendarMock());
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-15', proId);
      expect(slots).toHaveLength(SLOTS_PER_DAY_30M);
    });

    it('returns empty array when "now" is past business hours close', async () => {
      jest.setSystemTime(new Date('2026-07-15T22:00:00.000Z')); // 19:00 BRT — clinic closed
      const svc = await build(makePrismaMock(), makeCalendarMock());
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-15', proId);
      expect(slots).toEqual([]);
    });

    it('returns empty array for a fully past date', async () => {
      const svc = await build(makePrismaMock(), makeCalendarMock());
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-10', proId);
      expect(slots).toEqual([]);
    });
  });

  describe('DB-booked slot exclusion', () => {
    it('excludes a slot already booked in the DB', async () => {
      const prisma = makePrismaMock();
      // 14:30 UTC = 11:30 BRT — last slot of morning block (before lunch).
      prisma.event.findMany.mockResolvedValue([
        { startsAt: new Date('2026-07-16T14:30:00.000Z') },
      ]);
      const svc = await build(prisma, makeCalendarMock());
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-16', proId);
      expect(slots).not.toContain('2026-07-16T14:30:00.000Z');
      expect(slots).toHaveLength(SLOTS_PER_DAY_30M - 1);
    });

    it('excludes multiple DB bookings', async () => {
      const prisma = makePrismaMock();
      prisma.event.findMany.mockResolvedValue([
        { startsAt: new Date('2026-07-16T11:00:00.000Z') },
        { startsAt: new Date('2026-07-16T12:00:00.000Z') },
        { startsAt: new Date('2026-07-16T20:30:00.000Z') },
      ]);
      const svc = await build(prisma, makeCalendarMock());
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-16', proId);
      expect(slots).toHaveLength(SLOTS_PER_DAY_30M - 3);
    });
  });

  describe('Google Calendar integration', () => {
    it('intersects DB-free with GCal-free when professional has GCal connected', async () => {
      const prisma = makePrismaMock();
      prisma.event.findMany.mockResolvedValue([
        { startsAt: new Date('2026-07-16T11:00:00.000Z') },
      ]);
      // GCal claims only two slots free
      const calendar = makeCalendarMock({
        profHasGcal: true,
        gcalSlots: ['2026-07-16T12:00:00.000Z', '2026-07-16T13:00:00.000Z'],
      });
      const svc = await build(prisma, calendar);
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-16', proId);
      expect(slots).toEqual([
        '2026-07-16T12:00:00.000Z',
        '2026-07-16T13:00:00.000Z',
      ]);
    });

    it('keeps a PostgreSQL booking blocked when GCal reports the slot free', async () => {
      // A manual remote deletion is a reconciliation conflict. It must not
      // silently release the authoritative local appointment.
      const prisma = makePrismaMock();
      prisma.event.findMany.mockResolvedValue([
        {
          id: 'orphan-1',
          startsAt: new Date('2026-07-16T12:00:00.000Z'),
          status: 'scheduled',
          reservedUntil: null,
          metadata: { googleEventId: 'g-deleted' },
        },
      ]);
      const calendar = makeCalendarMock({
        profHasGcal: true,
        gcalSlots: ['2026-07-16T11:00:00.000Z', '2026-07-16T12:00:00.000Z'],
      });
      const svc = await build(prisma, calendar);
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-16', proId);

      expect(slots).toEqual(['2026-07-16T11:00:00.000Z']);
      expect(prisma.event.update).not.toHaveBeenCalled();
    });

    it('does NOT auto-cancel an active pre-reservation even if GCal lists the slot as free', async () => {
      // Pre-reservations live only in our DB until confirm — GCal mirror happens
      // on confirm. So a 'reserved' row with valid TTL must keep blocking the
      // slot, regardless of what GCal currently shows.
      const reservedUntil = new Date(Date.now() + 60_000); // 1 min in the future
      const prisma = makePrismaMock();
      prisma.event.findMany.mockResolvedValue([
        {
          id: 'res-1',
          startsAt: new Date('2026-07-16T12:00:00.000Z'),
          status: 'reserved',
          reservedUntil,
          metadata: {},
        },
      ]);
      const calendar = makeCalendarMock({
        profHasGcal: true,
        gcalSlots: ['2026-07-16T11:00:00.000Z', '2026-07-16T12:00:00.000Z'],
      });
      const svc = await build(prisma, calendar);
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-16', proId);

      expect(slots).toEqual(['2026-07-16T11:00:00.000Z']);
      expect(prisma.event.update).not.toHaveBeenCalled();
    });

    it('fails closed when the connected GCal cannot be consulted', async () => {
      const calendar = makeCalendarMock({
        profHasGcal: true,
        gcalSlots: new Error('gcal down'),
      });
      const svc = await build(makePrismaMock(), calendar);
      await expect(
        svc.getAvailableSlots(tenantId, '2026-07-16', proId),
      ).rejects.toMatchObject({ status: 503 });
      expect(calendar.getAvailableSlotsFor).toHaveBeenCalledTimes(1);
    });

    it('does NOT call GCal when professional has no GCal connection (silent disconnect safe)', async () => {
      const calendar = makeCalendarMock({ profHasGcal: false });
      const svc = await build(makePrismaMock(), calendar);
      await svc.getAvailableSlots(tenantId, '2026-07-16', proId);
      expect(calendar.getAvailableSlotsFor).not.toHaveBeenCalled();
    });

    it('fails closed when a previously connected professional calendar is disconnected', async () => {
      const calendar = makeCalendarMock({
        mirrorError: Object.assign(new Error('calendar disconnected'), {
          status: 503,
        }),
      });
      const svc = await build(makePrismaMock(), calendar);

      await expect(
        svc.getAvailableSlots(tenantId, '2026-07-16', proId),
      ).rejects.toMatchObject({ status: 503 });
      expect(calendar.getAvailableSlotsFor).not.toHaveBeenCalled();
    });

    it('uses tenant-level GCal when provider=google even without professional connection', async () => {
      // 16:00 UTC = 13:00 BRT — first slot after lunch, definitely in the grid.
      const calendar = makeCalendarMock({
        provider: 'google',
        profHasGcal: false,
        gcalSlots: ['2026-07-16T16:00:00.000Z'],
      });
      const svc = await build(makePrismaMock(), calendar);
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-16', proId);
      expect(slots).toEqual(['2026-07-16T16:00:00.000Z']);
    });
  });

  describe('combined past + DB + GCal filtering on today', () => {
    it('removes past slots, keeps GCal-confirmed-busy, and ignores GCal-only-busy', async () => {
      const prisma = makePrismaMock();
      // DB-book 16:00 UTC = 13:00 BRT — but GCal also marks this busy (not in
      // gcalFreeSet), so this is a confirmed booking, not an orphan.
      prisma.event.findMany.mockResolvedValue([
        {
          id: 'ev-1',
          startsAt: new Date('2026-07-15T16:00:00.000Z'),
          status: 'scheduled',
          reservedUntil: null,
          metadata: {},
        },
      ]);
      const calendar = makeCalendarMock({
        profHasGcal: true,
        gcalSlots: [
          '2026-07-15T14:30:00.000Z', // 11:30 BRT — free in GCal, no DB row, in future — keep
          '2026-07-15T17:00:00.000Z', // 14:00 BRT — free in GCal, no DB row — keep
          // 16:00 UTC (DB-booked) intentionally omitted → GCal also marks busy → keep blocked
        ],
      });
      const svc = await build(prisma, calendar);
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-15', proId);

      expect(slots).toEqual([
        '2026-07-15T14:30:00.000Z',
        '2026-07-15T17:00:00.000Z',
      ]);
      expect(prisma.event.update).not.toHaveBeenCalled();
    });
  });

  describe('slot duration', () => {
    it('produces 60-min slots when durationMins=60', async () => {
      const svc = await build(makePrismaMock(), makeCalendarMock());
      const slots = await svc.getAvailableSlots(
        tenantId,
        '2026-07-16',
        proId,
        60,
      );
      // 4h morning + 5h afternoon = 9 hourly slots.
      expect(slots).toHaveLength(9);
      expect(slots[1]).toBe('2026-07-16T12:00:00.000Z');
    });
  });
});

// Suppress unused import lint warning for ALL_SLOTS_2026_07_15 — kept as a reference for readers.
void ALL_SLOTS_2026_07_15;

describe('EventsService.create — Google Calendar mirror', () => {
  const tenantId = '00000000-0000-0000-0000-000000000000';
  const proId = '11111111-1111-1111-1111-111111111111';
  const contactId = '22222222-2222-2222-2222-222222222222';

  const FAKE_NOW_ISO = '2026-07-15T14:00:00.000Z';
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(FAKE_NOW_ISO));
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function makeCreateMocks(opts: { mirror: boolean }) {
    const createdEvent = {
      id: 'ev-1',
      title: 'Consulta',
      type: 'consulta',
      startsAt: new Date('2026-07-16T13:00:00.000Z'),
      endsAt: null,
      status: 'scheduled',
      metadata: {},
      calendarSyncStatus: opts.mirror ? 'PENDING' : 'NOT_REQUIRED',
      calendarSyncVersion: opts.mirror ? 1 : 0,
      calendarSyncedVersion: 0,
      calendarEventId: null,
      calendarEventLink: null,
      contact: { id: contactId, name: 'Maria', phone: null },
      professional: { name: 'Dr. A' },
    };
    const prisma = {
      professional: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ workingHours: null, slotDurationMins: 30 }),
      },
      event: {
        create: jest.fn().mockResolvedValue(createdEvent),
        update: jest.fn().mockResolvedValue({
          ...createdEvent,
          metadata: {
            googleEventId: 'g-1',
            googleLink: 'https://gcal.example/e/g-1',
          },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        delete: jest.fn().mockResolvedValue({ id: 'ev-1' }),
      },
      calendarOutboxCommand: {
        create: jest.fn().mockResolvedValue({ id: 'cmd-1' }),
      },
    };
    (prisma as any).$transaction = jest.fn(async (callback: any) =>
      callback(prisma),
    );
    const calendar: any = {
      getProvider: jest.fn().mockResolvedValue('internal'),
      professionalHasGoogleCalendar: jest.fn().mockResolvedValue(false),
      shouldMirrorToGoogle: jest.fn().mockResolvedValue(opts.mirror),
      createGoogleEvent: jest.fn(),
    };
    return { prisma, calendar };
  }

  const dto = {
    title: 'Consulta',
    type: 'consulta',
    startsAt: '2026-07-16T13:00:00.000Z',
    contactId,
    professionalId: proId,
  };

  it('skips GCal mirror when not configured (mirror=false) — booking succeeds without a Google event id', async () => {
    const { prisma, calendar } = makeCreateMocks({ mirror: false });
    const svc = await build(prisma as any, calendar);
    const res = await svc.create(tenantId, dto);
    expect(res.googleEventId).toBeNull();
    expect(calendar.createGoogleEvent).not.toHaveBeenCalled();
    expect(prisma.calendarOutboxCommand.create).not.toHaveBeenCalled();
  });

  it('creates a hold and confirms it synchronously when Google is authoritative', async () => {
    const { prisma, calendar } = makeCreateMocks({ mirror: true });
    const svc = await build(prisma as any, calendar);
    const reservation = {
      id: 'reservation-1',
      status: 'reserved',
    } as any;
    const confirmed = {
      id: 'reservation-1',
      title: 'Consulta',
      type: 'consulta',
      startsAt: new Date(dto.startsAt),
      endsAt: new Date('2026-07-16T13:30:00.000Z'),
      status: 'scheduled',
      metadata: {},
      calendarSyncStatus: 'SYNCED',
      calendarSyncVersion: 1,
      calendarSyncedVersion: 1,
      calendarEventId: 'g-1',
      calendarEventLink: null,
      professionalId: proId,
      contact: { id: contactId, name: 'Maria', phone: null },
      professional: { name: 'Dr. A' },
    } as any;
    jest.spyOn(svc, 'reserve').mockResolvedValue(reservation);
    jest.spyOn(svc, 'confirmReservation').mockResolvedValue(confirmed);
    const res = await svc.create(tenantId, dto);
    expect(svc.reserve).toHaveBeenCalledWith(tenantId, dto);
    expect(svc.confirmReservation).toHaveBeenCalledWith(
      tenantId,
      reservation.id,
    );
    expect(res).toBe(confirmed);
    expect(res.calendarSyncStatus).toBe('SYNCED');
  });

  it('does not return a false booking success when authoritative confirmation fails', async () => {
    const { prisma, calendar } = makeCreateMocks({ mirror: true });
    const svc = await build(prisma as any, calendar);
    jest
      .spyOn(svc, 'reserve')
      .mockResolvedValue({ id: 'reservation-1' } as any);
    jest
      .spyOn(svc, 'confirmReservation')
      .mockRejectedValue(new Error('Google unavailable'));
    await expect(svc.create(tenantId, dto as any)).rejects.toThrow(
      'Google unavailable',
    );
    expect(svc.confirmReservation).toHaveBeenCalledTimes(1);
  });
});

describe('EventsService.findAll — GCal reconciliation (reconcile=true)', () => {
  const tenantId = '00000000-0000-0000-0000-000000000000';
  const contactId = '22222222-2222-2222-2222-222222222222';
  const proId = '11111111-1111-1111-1111-111111111111';

  function makeRow(overrides: Partial<any> = {}) {
    return {
      id: 'ev-A',
      title: 'Consulta',
      type: 'consulta',
      startsAt: new Date('2026-07-20T13:00:00.000Z'),
      endsAt: null,
      status: 'scheduled',
      metadata: { googleEventId: 'g-A' },
      calendarSyncStatus: 'SYNCED',
      calendarSyncVersion: 1,
      calendarSyncedVersion: 1,
      calendarEventId: 'g-A',
      calendarEventLink: null,
      professionalId: proId,
      contact: { id: contactId, name: 'Maria', phone: null },
      professional: { name: 'Dr. A' },
      ...overrides,
    };
  }

  it('skips reconciliation entirely when reconcile=false (no GCal round-trips)', async () => {
    const row = makeRow();
    const prisma = {
      event: {
        findMany: jest.fn().mockResolvedValue([row]),
      },
    };
    const reconciliation = {
      reconcileTenantEvents: jest.fn(),
    };
    const svc = await build(
      prisma as any,
      { shouldMirrorToGoogle: jest.fn().mockResolvedValue(false) },
      reconciliation,
    );
    const res = await svc.findAll(tenantId, undefined, undefined, contactId);
    expect(reconciliation.reconcileTenantEvents).not.toHaveBeenCalled();
    expect(prisma.event.findMany).toHaveBeenCalledTimes(1);
    expect(res).toHaveLength(1);
  });

  it('keeps a missing remote event scheduled and exposes an explicit conflict', async () => {
    const row = makeRow();
    const conflicted = makeRow({ calendarSyncStatus: 'CONFLICT' });
    const prisma = {
      event: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([row])
          .mockResolvedValueOnce([conflicted]),
      },
    };
    const reconciliation = {
      reconcileTenantEvents: jest.fn().mockResolvedValue(undefined),
    };
    const svc = await build(
      prisma as any,
      { shouldMirrorToGoogle: jest.fn().mockResolvedValue(false) },
      reconciliation,
    );
    const res = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(reconciliation.reconcileTenantEvents).toHaveBeenCalledWith(
      tenantId,
      ['ev-A'],
    );
    expect(res[0].status).toBe('scheduled');
    expect(res[0].calendarSyncStatus).toBe('CONFLICT');
  });

  it('returns the reconciled PostgreSQL time after a safe remote move', async () => {
    const row = makeRow();
    const movedStart = '2026-07-20T15:00:00.000Z';
    const moved = makeRow({
      startsAt: new Date(movedStart),
      calendarSyncVersion: 2,
      calendarSyncedVersion: 2,
    });
    const prisma = {
      event: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([row])
          .mockResolvedValueOnce([moved]),
      },
    };
    const reconciliation = {
      reconcileTenantEvents: jest.fn().mockResolvedValue(undefined),
    };
    const svc = await build(
      prisma as any,
      { shouldMirrorToGoogle: jest.fn().mockResolvedValue(false) },
      reconciliation,
    );
    const res = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(reconciliation.reconcileTenantEvents).toHaveBeenCalledWith(
      tenantId,
      ['ev-A'],
    );
    expect(res[0].startsAt).toBe(movedStart);
    expect(res[0].calendarSyncVersion).toBe(2);
  });

  it('refreshes the row after an idempotent reconciliation pass', async () => {
    const row = makeRow();
    const prisma = {
      event: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([row])
          .mockResolvedValueOnce([row]),
      },
    };
    const reconciliation = {
      reconcileTenantEvents: jest.fn().mockResolvedValue(undefined),
    };
    const svc = await build(
      prisma as any,
      { shouldMirrorToGoogle: jest.fn().mockResolvedValue(false) },
      reconciliation,
    );
    const result = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(prisma.event.findMany).toHaveBeenCalledTimes(2);
    expect(result[0].startsAt).toBe(row.startsAt.toISOString());
  });

  it('keeps the original event when reconciliation defers a transient failure', async () => {
    const row = makeRow();
    const prisma = {
      event: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([row])
          .mockResolvedValueOnce([row]),
      },
    };
    const reconciliation = {
      reconcileTenantEvents: jest.fn().mockResolvedValue(undefined),
    };
    const svc = await build(
      prisma as any,
      { shouldMirrorToGoogle: jest.fn().mockResolvedValue(false) },
      reconciliation,
    );
    const res = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(reconciliation.reconcileTenantEvents).toHaveBeenCalledTimes(1);
    expect(res).toHaveLength(1);
    expect(res[0].status).toBe('scheduled');
  });

  it('delegates provider filtering to the tenant-scoped reconciliation service', async () => {
    const row = makeRow({
      metadata: {},
      calendarEventId: null,
      calendarSyncStatus: 'NOT_REQUIRED',
    });
    const prisma = {
      event: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([row])
          .mockResolvedValueOnce([row]),
      },
    };
    const reconciliation = {
      reconcileTenantEvents: jest.fn().mockResolvedValue(undefined),
    };
    const svc = await build(
      prisma as any,
      { shouldMirrorToGoogle: jest.fn().mockResolvedValue(false) },
      reconciliation,
    );
    await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(reconciliation.reconcileTenantEvents).toHaveBeenCalledWith(
      tenantId,
      ['ev-A'],
    );
  });

  it('keeps the old local time and exposes conflict when the remote target is occupied', async () => {
    const row = makeRow();
    const conflicted = makeRow({ calendarSyncStatus: 'CONFLICT' });
    const prisma = {
      event: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([row])
          .mockResolvedValueOnce([conflicted]),
      },
    };
    const reconciliation = {
      reconcileTenantEvents: jest.fn().mockResolvedValue(undefined),
    };
    const svc = await build(
      prisma as any,
      { shouldMirrorToGoogle: jest.fn().mockResolvedValue(false) },
      reconciliation,
    );
    const res = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(res[0].startsAt).toBe(row.startsAt.toISOString());
    expect(res[0].calendarSyncStatus).toBe('CONFLICT');
  });

  it('synchronizes configured calendars even when the dashboard has no local events yet', async () => {
    const external = {
      id: 'projection-1',
      displayTitle: 'Ocupado no Google',
      startsAt: new Date('2026-07-20T14:00:00.000Z'),
      endsAt: new Date('2026-07-20T15:00:00.000Z'),
      professionalId: proId,
      professional: { name: 'Dr. A' },
      googleEventId: 'personal-1',
      blocking: true,
      privateEvent: true,
      allDay: false,
    };
    const prisma = {
      event: { findMany: jest.fn().mockResolvedValue([]) },
      googleCalendarConnection: {
        findMany: jest.fn().mockResolvedValue([{ professionalId: proId }]),
      },
      googleCalendarRemoteEvent: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([external]),
      },
    };
    const calendar = {
      discoverConfiguredConnections: jest.fn().mockResolvedValue(1),
      shouldMirrorToGoogle: jest.fn().mockResolvedValue(true),
    };
    const googleSync = {
      syncOwnerNow: jest.fn().mockResolvedValue(undefined),
    };
    const svc = await build(
      prisma as any,
      calendar,
      undefined,
      undefined,
      undefined,
      googleSync,
    );

    const result = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );

    expect(calendar.discoverConfiguredConnections).toHaveBeenCalledTimes(1);
    expect(googleSync.syncOwnerNow).toHaveBeenCalledWith(tenantId, proId);
    expect(result).toEqual([
      expect.objectContaining({
        id: 'google:projection-1',
        source: 'google_external',
        readOnly: true,
        blocking: true,
        privateEvent: true,
      }),
    ]);
  });
});

describe('EventsService.remove — Google Calendar authority', () => {
  const tenantId = '00000000-0000-0000-0000-000000000000';
  const evId = 'ev-1';

  it('delegates a connected cancellation to the synchronous provider-first mutation', async () => {
    const authoritative = {
      id: evId,
      tenantId,
      professionalId: 'p-1',
      contactId: null,
      status: 'scheduled',
      calendarEventId: 'g-1',
      calendarSyncVersion: 2,
      calendarSyncedVersion: 2,
      version: 1,
      title: 'Consulta',
      type: 'consulta',
      startsAt: new Date('2026-07-20T13:00:00.000Z'),
      endsAt: new Date('2026-07-20T13:30:00.000Z'),
      reservedUntil: null,
      metadata: {},
      contact: null,
      professional: { name: 'Dr. A' },
    };
    const prisma = {
      event: {
        findFirst: jest.fn().mockResolvedValue({
          id: evId,
          professionalId: 'p-1',
          status: 'scheduled',
          calendarEventId: 'g-1',
          calendarSyncVersion: 2,
          version: 1,
        }),
        findFirstOrThrow: jest.fn().mockResolvedValue(authoritative),
        update: jest.fn(),
      },
      calendarOutboxCommand: {
        create: jest.fn().mockResolvedValue({ id: 'cmd-delete' }),
      },
      eventReschedule: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const calendar: any = {
      shouldMirrorToGoogle: jest.fn(),
      deleteGoogleEvent: jest.fn(),
    };
    const mutations = {
      cancelScheduled: jest.fn().mockResolvedValue({
        ...authoritative,
        status: 'cancelled',
        version: 2,
      }),
    };
    const svc = await build(
      prisma as any,
      calendar,
      undefined,
      undefined,
      mutations,
    );
    await svc.remove(tenantId, evId);
    expect(mutations.cancelScheduled).toHaveBeenCalledWith(authoritative);
    expect(prisma.event.update).not.toHaveBeenCalled();
    expect(prisma.calendarOutboxCommand.create).not.toHaveBeenCalled();
    expect(calendar.deleteGoogleEvent).not.toHaveBeenCalled();
  });

  it('does not advance the generation or enqueue again when cancellation is replayed', async () => {
    const prisma = {
      event: {
        findFirst: jest.fn().mockResolvedValue({
          id: evId,
          professionalId: 'p-1',
          status: 'cancelled',
          calendarEventId: 'g-1',
          calendarSyncVersion: 3,
        }),
        update: jest.fn(),
      },
      calendarOutboxCommand: { create: jest.fn() },
      $transaction: jest.fn(),
    };
    const calendar = {
      shouldMirrorToGoogle: jest.fn(),
      deleteGoogleEvent: jest.fn(),
    };
    const svc = await build(prisma, calendar);

    await expect(svc.remove(tenantId, evId)).resolves.toEqual({ id: evId });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.event.update).not.toHaveBeenCalled();
    expect(prisma.calendarOutboxCommand.create).not.toHaveBeenCalled();
    expect(calendar.shouldMirrorToGoogle).not.toHaveBeenCalled();
    expect(calendar.deleteGoogleEvent).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 2 — an expired pre-reservation must NEVER permanently block a slot.
//
// This is the safety net behind the "release is best-effort" design in
// ConversationAgentStateService: even if the explicit release never happens
// (infra failure, lost reference, crash between reserve and release), the slot
// must return to the pool on its own. Three independent mechanisms are asserted
// here, because the partial unique index
//   (tenantId, professionalId, startsAt) WHERE status <> 'cancelled'
// still counts an expired-but-'reserved' row.
// ─────────────────────────────────────────────────────────────────────────────

describe('EventsService — expired reservations never permanently block a slot', () => {
  const tenantId = '00000000-0000-0000-0000-000000000000';
  const proId = '11111111-1111-1111-1111-111111111111';
  const SLOT_ISO = '2026-07-15T17:00:00.000Z'; // 14:00 BRT, inside working hours
  const FAKE_NOW_ISO = '2026-07-15T14:00:00.000Z';

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(FAKE_NOW_ISO));
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  // ── Mechanism 1: availability ignores expired reservations ────────────────

  it('offers the slot again once the reservation TTL has passed (availability ignores it)', async () => {
    const prisma = makePrismaMock();
    prisma.event.findMany.mockResolvedValue([
      {
        id: 'stale-reservation',
        startsAt: new Date(SLOT_ISO),
        status: 'reserved',
        // TTL expired 5 minutes ago and the release never happened.
        reservedUntil: new Date('2026-07-15T13:55:00.000Z'),
        metadata: null,
      },
    ]);
    const svc = await build(prisma, makeCalendarMock());

    const slots = await svc.getAvailableSlots(tenantId, '2026-07-15', proId);
    expect(slots).toContain(SLOT_ISO);
  });

  it('control: an ACTIVE reservation still hides the slot', async () => {
    const prisma = makePrismaMock();
    prisma.event.findMany.mockResolvedValue([
      {
        id: 'live-reservation',
        startsAt: new Date(SLOT_ISO),
        status: 'reserved',
        reservedUntil: new Date('2026-07-15T14:05:00.000Z'), // still valid
        metadata: null,
      },
    ]);
    const svc = await build(prisma, makeCalendarMock());

    const slots = await svc.getAvailableSlots(tenantId, '2026-07-15', proId);
    expect(slots).not.toContain(SLOT_ISO);
  });

  // ── Mechanism 2: the booking path clears stale rows before inserting ──────

  it('reserve() cancels the stale row first, so the unique index cannot block the new booking', async () => {
    const prisma: any = {
      event: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({
          id: 'ev-new',
          title: 'Consulta',
          type: 'consulta',
          startsAt: new Date(SLOT_ISO),
          endsAt: null,
          status: 'reserved',
          metadata: {},
          contact: null,
          professional: { name: 'Dr. A' },
        }),
      },
      professional: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ workingHours: null, slotDurationMins: 30 }),
      },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(async (work: any) => work(prisma));
    const svc = await build(prisma, makeCalendarMock());

    const res = await svc.reserve(tenantId, {
      title: 'Consulta',
      startsAt: SLOT_ISO,
      professionalId: proId,
    });

    // The stale-reservation sweep must run for exactly this slot BEFORE insert.
    expect(prisma.event.updateMany).toHaveBeenCalledWith({
      where: {
        tenantId,
        professionalId: proId,
        startsAt: new Date(SLOT_ISO),
        status: 'reserved',
        reservedUntil: { lt: new Date(FAKE_NOW_ISO) },
      },
      data: { status: 'cancelled', version: { increment: 1 } },
    });
    const sweepOrder = prisma.event.updateMany.mock.invocationCallOrder[0];
    const insertOrder = prisma.event.create.mock.invocationCallOrder[0];
    expect(sweepOrder).toBeLessThan(insertOrder);
    expect(res.id).toBe('ev-new');
  });

  it('create() also sweeps stale reservations before booking the same slot', async () => {
    const prisma: any = {
      event: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({
          id: 'ev-direct',
          title: 'Consulta',
          type: 'consulta',
          startsAt: new Date(SLOT_ISO),
          endsAt: null,
          status: 'scheduled',
          metadata: {},
          contact: null,
          professional: { name: 'Dr. A' },
        }),
      },
      professional: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ workingHours: null, slotDurationMins: 30 }),
      },
      contact: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const calendar: any = {
      ...makeCalendarMock(),
      shouldMirrorToGoogle: jest.fn().mockResolvedValue(false),
    };
    const svc = await build(prisma, calendar);

    await svc.create(tenantId, {
      title: 'Consulta',
      startsAt: SLOT_ISO,
      professionalId: proId,
    });

    expect(prisma.event.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'reserved',
          reservedUntil: { lt: new Date(FAKE_NOW_ISO) },
        }),
        data: {
          status: 'cancelled',
          version: { increment: 1 },
        },
      }),
    );
  });

  // ── Mechanism 3: an expired reservation can never be confirmed ────────────

  it('confirmReservation refuses an expired reservation (409) instead of silently confirming', async () => {
    const prisma: any = {
      event: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'stale-reservation',
          tenantId,
          status: 'reserved',
          reservedUntil: new Date('2026-07-15T13:55:00.000Z'), // past
          startsAt: new Date(SLOT_ISO),
          metadata: {},
          contact: null,
          professional: { name: 'Dr. A' },
        }),
        update: jest.fn(),
      },
    };
    const svc = await build(prisma, makeCalendarMock());

    await expect(
      svc.confirmReservation(tenantId, 'stale-reservation'),
    ).rejects.toThrow(/expirou/i);
    // Nothing was promoted to 'scheduled'.
    expect(prisma.event.update).not.toHaveBeenCalled();
  });

  // ── releaseReservation is still able to clean a stale row (retry path) ────

  it('releaseReservation still cancels an expired-but-reserved row (compensation retry works)', async () => {
    const prisma: any = {
      event: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'stale-reservation',
          status: 'reserved',
          version: 3,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const svc = await build(prisma, makeCalendarMock());

    const res = await svc.releaseReservation(tenantId, 'stale-reservation');
    expect(res).toEqual({ id: 'stale-reservation', status: 'cancelled' });
    expect(prisma.event.update).toHaveBeenCalledWith({
      where: {
        id: 'stale-reservation',
        tenantId,
        status: 'reserved',
        version: 3,
      },
      data: {
        status: 'cancelled',
        reservedUntil: null,
        version: { increment: 1 },
      },
    });
  });
});
