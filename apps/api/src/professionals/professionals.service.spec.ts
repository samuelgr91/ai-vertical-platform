import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ProfessionalsService } from './professionals.service';
import { PrismaService } from '../prisma/prisma.service';
import { EventsService } from '../events/events.service';

async function build(events: any): Promise<ProfessionalsService> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      ProfessionalsService,
      { provide: PrismaService, useValue: {} },
      { provide: EventsService, useValue: events },
    ],
  }).compile();
  return moduleRef.get(ProfessionalsService);
}

describe('ProfessionalsService.findNextAvailable', () => {
  const tenantId = '00000000-0000-0000-0000-000000000000';
  const proId = '11111111-1111-1111-1111-111111111111';

  // 2026-07-15 16:00 UTC = 13:00 BRT (well past business start)
  const FAKE_NOW = new Date('2026-07-15T16:00:00.000Z');
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(FAKE_NOW);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects non-UUID professionalId', async () => {
    const svc = await build({ getAvailableSlots: jest.fn() });
    await expect(svc.findNextAvailable(tenantId, 'not-a-uuid')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns today when today still has slots (does not skip to tomorrow)', async () => {
    const events = {
      getAvailableSlots: jest.fn().mockResolvedValueOnce(['2026-07-15T18:00:00.000Z', '2026-07-15T18:30:00.000Z']),
    };
    const svc = await build(events);
    const res = await svc.findNextAvailable(tenantId, proId);
    expect(res?.date).toBe('2026-07-15');
    expect(events.getAvailableSlots).toHaveBeenCalledTimes(1);
    expect(events.getAvailableSlots).toHaveBeenCalledWith(tenantId, '2026-07-15', proId, 30);
  });

  it('rolls to tomorrow when today returns empty (e.g. after business close)', async () => {
    const events = {
      getAvailableSlots: jest.fn()
        .mockResolvedValueOnce([])                                  // today
        .mockResolvedValueOnce(['2026-07-16T11:00:00.000Z']),       // tomorrow
    };
    const svc = await build(events);
    const res = await svc.findNextAvailable(tenantId, proId);
    expect(res?.date).toBe('2026-07-16');
    expect(events.getAvailableSlots).toHaveBeenNthCalledWith(1, tenantId, '2026-07-15', proId, 30);
    expect(events.getAvailableSlots).toHaveBeenNthCalledWith(2, tenantId, '2026-07-16', proId, 30);
  });

  it('returns null when daysAhead exhausted with no slots', async () => {
    const events = { getAvailableSlots: jest.fn().mockResolvedValue([]) };
    const svc = await build(events);
    const res = await svc.findNextAvailable(tenantId, proId, 3);
    expect(res).toBeNull();
    expect(events.getAvailableSlots).toHaveBeenCalledTimes(3);
  });

  it('honors explicit startDate and starts the search there (not the day before)', async () => {
    const events = {
      getAvailableSlots: jest.fn().mockResolvedValueOnce(['2026-08-01T11:00:00.000Z']),
    };
    const svc = await build(events);
    const res = await svc.findNextAvailable(tenantId, proId, 14, 30, '2026-08-01');
    expect(res?.date).toBe('2026-08-01');
    expect(events.getAvailableSlots).toHaveBeenNthCalledWith(1, tenantId, '2026-08-01', proId, 30);
  });

  it('walks forward day-by-day from the start anchor', async () => {
    const events = {
      getAvailableSlots: jest.fn()
        .mockResolvedValueOnce([])                              // 2026-08-01
        .mockResolvedValueOnce([])                              // 2026-08-02
        .mockResolvedValueOnce(['2026-08-03T13:00:00.000Z']),   // 2026-08-03
    };
    const svc = await build(events);
    const res = await svc.findNextAvailable(tenantId, proId, 14, 30, '2026-08-01');
    expect(res?.date).toBe('2026-08-03');
    const calledDates = events.getAvailableSlots.mock.calls.map((c: any[]) => c[1]);
    expect(calledDates).toEqual(['2026-08-01', '2026-08-02', '2026-08-03']);
  });

  it('uses BRT-anchored "today" so a UTC-evening run still resolves to the local calendar date', async () => {
    // 2026-07-16 02:00 UTC = 2026-07-15 23:00 BRT — local date is still 15th.
    jest.setSystemTime(new Date('2026-07-16T02:00:00.000Z'));
    const events = {
      getAvailableSlots: jest.fn()
        .mockResolvedValueOnce([])                              // today (BRT 15th) — past close
        .mockResolvedValueOnce(['2026-07-16T11:00:00.000Z']),   // BRT 16th
    };
    const svc = await build(events);
    const res = await svc.findNextAvailable(tenantId, proId);
    expect(events.getAvailableSlots).toHaveBeenNthCalledWith(1, tenantId, '2026-07-15', proId, 30);
    expect(res?.date).toBe('2026-07-16');
  });
});
