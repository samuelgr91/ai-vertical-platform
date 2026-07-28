import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { EventsService } from './events.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  CalendarService,
  GoogleCalendarSyncError,
} from '../calendar/calendar.service';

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
  } = {},
) {
  const mock = {
    getProvider: jest.fn().mockResolvedValue(opts.provider ?? 'internal'),
    professionalHasGoogleCalendar: jest
      .fn()
      .mockResolvedValue(opts.profHasGcal ?? false),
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

async function build(prisma: any, calendar: any): Promise<EventsService> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      EventsService,
      { provide: PrismaService, useValue: prisma },
      { provide: CalendarService, useValue: calendar },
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

    it('treats DB rows as orphans when GCal says the slot is free, auto-cancels them, and returns the slot as available', async () => {
      // Real-world: a doctor deletes the event directly in the Google Calendar UI.
      // The DB row stays 'scheduled' but GCal no longer holds it. GCal is the
      // source of truth, so the slot must be returned as available — and we have
      // to cancel the orphan row so the next reserve isn't blocked by the partial
      // unique index on (tenant, professional, startsAt).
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

      expect(slots).toEqual([
        '2026-07-16T11:00:00.000Z',
        '2026-07-16T12:00:00.000Z',
      ]);
      expect(prisma.event.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'orphan-1' },
          data: expect.objectContaining({
            status: 'cancelled',
            metadata: expect.objectContaining({
              googleEventId: 'g-deleted',
              autoCancelledReason: 'gcal-deleted-externally',
            }),
          }),
        }),
      );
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

    it('falls back to DB-only when GCal call throws', async () => {
      const calendar = makeCalendarMock({
        profHasGcal: true,
        gcalSlots: new Error('gcal down'),
      });
      const svc = await build(makePrismaMock(), calendar);
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-16', proId);
      expect(slots).toHaveLength(SLOTS_PER_DAY_30M); // empty DB → all slots
    });

    it('does NOT call GCal when professional has no GCal connection (silent disconnect safe)', async () => {
      const calendar = makeCalendarMock({ profHasGcal: false });
      const svc = await build(makePrismaMock(), calendar);
      await svc.getAvailableSlots(tenantId, '2026-07-16', proId);
      expect(calendar.getAvailableSlotsFor).not.toHaveBeenCalled();
    });

    it('falls back to DB-only when professional GCal is stamped disconnected (no GCal round-trip)', async () => {
      // CalendarService.professionalHasGoogleCalendar returns false when the
      // disconnectedAt stamp is set (refresh failed permanently). EventsService
      // must therefore skip GCal entirely — never offer slots derived from a
      // calendar we can't safely query. DB-only result preserves whatever the
      // operator has booked manually.
      const calendar = makeCalendarMock({
        provider: 'internal',
        profHasGcal: false,
      });
      const prisma = makePrismaMock();
      prisma.event.findMany.mockResolvedValue([
        {
          id: 'db-1',
          startsAt: new Date('2026-07-16T12:00:00.000Z'),
          status: 'scheduled',
          reservedUntil: null,
          metadata: {},
        },
      ]);
      const svc = await build(prisma, calendar);
      const slots = await svc.getAvailableSlots(tenantId, '2026-07-16', proId);

      expect(calendar.getAvailableSlotsFor).not.toHaveBeenCalled();
      expect(slots).toHaveLength(SLOTS_PER_DAY_30M - 1);
      expect(slots).not.toContain('2026-07-16T12:00:00.000Z');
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

  function makeCreateMocks(opts: {
    mirror: boolean;
    createOutcome: 'ok' | 'sync-error';
  }) {
    const createdEvent = {
      id: 'ev-1',
      title: 'Consulta',
      type: 'consulta',
      startsAt: new Date('2026-07-16T13:00:00.000Z'),
      endsAt: null,
      status: 'scheduled',
      metadata: {},
      contact: { id: contactId, name: 'Maria', phone: null },
      professional: { name: 'Dr. A' },
    };
    const prisma = {
      contact: { findFirst: jest.fn().mockResolvedValue({ name: 'Maria' }) },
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
    };
    const calendar: any = {
      getProvider: jest.fn().mockResolvedValue('internal'),
      professionalHasGoogleCalendar: jest.fn().mockResolvedValue(false),
      shouldMirrorToGoogle: jest.fn().mockResolvedValue(opts.mirror),
      createGoogleEvent: jest.fn(),
    };
    if (opts.mirror) {
      if (opts.createOutcome === 'ok') {
        calendar.createGoogleEvent.mockResolvedValue({
          googleEventId: 'g-1',
          htmlLink: 'https://gcal.example/e/g-1',
        });
      } else {
        calendar.createGoogleEvent.mockRejectedValue(
          new GoogleCalendarSyncError('create', 'token expired'),
        );
      }
    }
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
    const { prisma, calendar } = makeCreateMocks({
      mirror: false,
      createOutcome: 'ok',
    });
    const svc = await build(prisma as any, calendar);
    const res = await svc.create(tenantId, dto);
    expect(res.googleEventId).toBeNull();
    expect(calendar.createGoogleEvent).not.toHaveBeenCalled();
    expect(prisma.event.delete).not.toHaveBeenCalled();
  });

  it('attaches googleEventId when mirror succeeds', async () => {
    const { prisma, calendar } = makeCreateMocks({
      mirror: true,
      createOutcome: 'ok',
    });
    const svc = await build(prisma as any, calendar);
    const res = await svc.create(tenantId, dto);
    expect(calendar.createGoogleEvent).toHaveBeenCalled();
    expect(prisma.event.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ googleEventId: 'g-1' }),
        }),
      }),
    );
    expect(res.id).toBe('ev-1');
  });

  it('rolls back the DB row and throws 503 when GCal mirror fails (no silent confirmations)', async () => {
    const { prisma, calendar } = makeCreateMocks({
      mirror: true,
      createOutcome: 'sync-error',
    });
    const svc = await build(prisma as any, calendar);
    await expect(svc.create(tenantId, dto as any)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(prisma.event.delete).toHaveBeenCalledWith({ where: { id: 'ev-1' } });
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
        update: jest.fn(),
      },
    };
    const calendar: any = {
      shouldMirrorToGoogle: jest.fn(),
      getGoogleEvent: jest.fn(),
    };
    const svc = await build(prisma as any, calendar);
    const res = await svc.findAll(tenantId, undefined, undefined, contactId);
    expect(calendar.shouldMirrorToGoogle).not.toHaveBeenCalled();
    expect(calendar.getGoogleEvent).not.toHaveBeenCalled();
    expect(prisma.event.update).not.toHaveBeenCalled();
    expect(res).toHaveLength(1);
  });

  it('marks DB row as cancelled when GCal reports the event no longer exists', async () => {
    const row = makeRow();
    const prisma = {
      event: {
        findMany: jest.fn().mockResolvedValue([row]),
        update: jest.fn().mockResolvedValue({
          ...row,
          status: 'cancelled',
          metadata: {
            googleEventId: 'g-A',
            autoCancelledReason: 'gcal-deleted-externally',
          },
        }),
      },
    };
    const calendar: any = {
      shouldMirrorToGoogle: jest.fn().mockResolvedValue(true),
      getGoogleEvent: jest.fn().mockResolvedValue(null),
    };
    const svc = await build(prisma as any, calendar);
    const res = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(calendar.getGoogleEvent).toHaveBeenCalledWith(
      tenantId,
      'g-A',
      proId,
    );
    expect(prisma.event.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ev-A' },
        data: expect.objectContaining({
          status: 'cancelled',
          metadata: expect.objectContaining({
            autoCancelledReason: 'gcal-deleted-externally',
          }),
        }),
      }),
    );
    expect(res[0].status).toBe('cancelled');
  });

  it('updates DB startsAt when doctor moved the event in GCal UI', async () => {
    const row = makeRow();
    const movedStart = '2026-07-20T15:00:00.000Z';
    const prisma = {
      event: {
        findMany: jest.fn().mockResolvedValue([row]),
        findFirst: jest.fn().mockResolvedValue(null), // no conflict at target slot
        update: jest.fn().mockResolvedValue({
          ...row,
          startsAt: new Date(movedStart),
          metadata: {
            googleEventId: 'g-A',
            reconciledStartsAt: 'X',
            previousStartsAt: row.startsAt.toISOString(),
          },
        }),
      },
    };
    const calendar: any = {
      shouldMirrorToGoogle: jest.fn().mockResolvedValue(true),
      getGoogleEvent: jest
        .fn()
        .mockResolvedValue({ startsAt: movedStart, status: 'confirmed' }),
    };
    const svc = await build(prisma as any, calendar);
    const res = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(prisma.event.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ev-A' },
        data: expect.objectContaining({
          startsAt: new Date(movedStart),
          metadata: expect.objectContaining({
            reconciledStartsAt: expect.any(String),
          }),
        }),
      }),
    );
    expect(res[0].startsAt).toBe(movedStart);
  });

  it('does NOT update when GCal startsAt matches DB (idempotent)', async () => {
    const row = makeRow();
    const prisma = {
      event: {
        findMany: jest.fn().mockResolvedValue([row]),
        update: jest.fn(),
      },
    };
    const calendar: any = {
      shouldMirrorToGoogle: jest.fn().mockResolvedValue(true),
      getGoogleEvent: jest.fn().mockResolvedValue({
        startsAt: row.startsAt.toISOString(),
        status: 'confirmed',
      }),
    };
    const svc = await build(prisma as any, calendar);
    await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(prisma.event.update).not.toHaveBeenCalled();
  });

  it('keeps the original event when GCal lookup throws (resilient to transient errors)', async () => {
    const row = makeRow();
    const prisma = {
      event: {
        findMany: jest.fn().mockResolvedValue([row]),
        update: jest.fn(),
      },
    };
    const calendar: any = {
      shouldMirrorToGoogle: jest.fn().mockResolvedValue(true),
      getGoogleEvent: jest.fn().mockRejectedValue(new Error('network down')),
    };
    const svc = await build(prisma as any, calendar);
    const res = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(prisma.event.update).not.toHaveBeenCalled();
    expect(res).toHaveLength(1);
    expect(res[0].status).toBe('scheduled');
  });

  it('skips events without googleEventId (e.g. clinics not using GCal mirror)', async () => {
    const row = makeRow({ metadata: {} });
    const prisma = {
      event: {
        findMany: jest.fn().mockResolvedValue([row]),
        update: jest.fn(),
      },
    };
    const calendar: any = {
      shouldMirrorToGoogle: jest.fn(),
      getGoogleEvent: jest.fn(),
    };
    const svc = await build(prisma as any, calendar);
    await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(calendar.getGoogleEvent).not.toHaveBeenCalled();
    expect(prisma.event.update).not.toHaveBeenCalled();
  });

  it('skips time-shift when target slot is already booked (would violate unique index)', async () => {
    const row = makeRow();
    const movedStart = '2026-07-20T15:00:00.000Z';
    const prisma = {
      event: {
        findMany: jest.fn().mockResolvedValue([row]),
        findFirst: jest.fn().mockResolvedValue({ id: 'ev-other' }), // conflict at target
        update: jest.fn(),
      },
    };
    const calendar: any = {
      shouldMirrorToGoogle: jest.fn().mockResolvedValue(true),
      getGoogleEvent: jest
        .fn()
        .mockResolvedValue({ startsAt: movedStart, status: 'confirmed' }),
    };
    const svc = await build(prisma as any, calendar);
    const res = await svc.findAll(
      tenantId,
      undefined,
      undefined,
      contactId,
      undefined,
      true,
    );
    expect(prisma.event.update).not.toHaveBeenCalled();
    expect(res[0].startsAt).toBe(row.startsAt.toISOString());
  });
});

describe('EventsService.remove — Google Calendar mirror', () => {
  const tenantId = '00000000-0000-0000-0000-000000000000';
  const evId = 'ev-1';

  it('stamps googleSyncError metadata when delete-mirror fails — but DOES NOT un-cancel', async () => {
    const meta = { googleEventId: 'g-1' };
    const prisma = {
      event: {
        findFirst: jest.fn().mockResolvedValue({
          id: evId,
          metadata: meta,
          professionalId: 'p-1',
        }),
        update: jest.fn().mockResolvedValue({ id: evId, status: 'cancelled' }),
      },
    };
    const calendar: any = {
      deleteGoogleEvent: jest
        .fn()
        .mockRejectedValue(new GoogleCalendarSyncError('delete', 'gcal 500')),
    };
    const svc = await build(prisma as any, calendar);
    await svc.remove(tenantId, evId);
    // First call cancels; second stamps sync error.
    expect(prisma.event.update).toHaveBeenCalledTimes(2);
    const stampCall = prisma.event.update.mock.calls[1][0];
    expect(stampCall.data.metadata).toMatchObject({
      googleSyncError: { op: 'delete', message: 'gcal 500' },
    });
    // Cancel itself never gets un-done.
    expect(prisma.event.update.mock.calls[0][0]).toEqual({
      where: { id: evId },
      data: { status: 'cancelled' },
    });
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
    };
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
        reservedUntil: { lt: expect.any(Date) },
      },
      data: { status: 'cancelled' },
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
          reservedUntil: { lt: expect.any(Date) },
        }),
        data: { status: 'cancelled' },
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
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 'stale-reservation', status: 'reserved' }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const svc = await build(prisma, makeCalendarMock());

    const res = await svc.releaseReservation(tenantId, 'stale-reservation');
    expect(res).toEqual({ id: 'stale-reservation', status: 'cancelled' });
    expect(prisma.event.update).toHaveBeenCalledWith({
      where: { id: 'stale-reservation' },
      data: { status: 'cancelled', reservedUntil: null },
    });
  });
});
