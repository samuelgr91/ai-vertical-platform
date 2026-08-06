/**
 * Layer 1 backend rules — GoogleCalendarService (opaque OAuth state / FreeBusy slot math / token refresh).
 *
 * Covers matriz IDs (cat 05 Calendário Google):
 *   101 (slots livres básicos) / 102 (busy opaco) / 103 (dia inteiro bloqueado) /
 *   116 (bloco externo invalida slot interno) / 117 (refresh em 401) /
 *   119 (fora do horário comercial) / 120 (timezone empurra borda) /
 *   121 (bloco externo de origem não-clínica) / 122 (borda meia-noite) /
 *   126 (privacidade: list-only, sem detalhe).
 *
 * Deterministic — googleapis is mocked. Jest hoists `jest.mock` to the top
 * of the file; variables referenced inside the factory MUST start with `mock`.
 */

const mockGenerateAuthUrl = jest.fn();
const mockSetCredentials = jest.fn();
const mockRefreshAccessToken = jest.fn();
const mockGetToken = jest.fn();
const mockUserinfoGet = jest.fn();
const mockCalendarListList = jest.fn();
const mockFreebusyQuery = jest.fn();
const mockEventsInsert = jest.fn();
const mockEventsList = jest.fn();
const mockEventsGet = jest.fn();
const mockEventsUpdate = jest.fn();
const mockEventsDelete = jest.fn();
const mockEventsWatch = jest.fn();
const mockChannelsStop = jest.fn();

jest.mock('googleapis', () => ({
  google: {
    auth: {
      OAuth2: jest.fn().mockImplementation(() => ({
        generateAuthUrl: mockGenerateAuthUrl,
        setCredentials: mockSetCredentials,
        refreshAccessToken: mockRefreshAccessToken,
        getToken: mockGetToken,
      })),
    },
    calendar: jest.fn(() => ({
      freebusy: { query: mockFreebusyQuery },
      events: {
        insert: mockEventsInsert,
        list: mockEventsList,
        get: mockEventsGet,
        update: mockEventsUpdate,
        delete: mockEventsDelete,
        watch: mockEventsWatch,
      },
      channels: { stop: mockChannelsStop },
      calendarList: { list: mockCalendarListList },
    })),
    oauth2: jest.fn(() => ({
      userinfo: { get: mockUserinfoGet },
    })),
  },
}));

import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { GoogleCalendarService } from './google-calendar.service';

async function build(): Promise<GoogleCalendarService> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      GoogleCalendarService,
      {
        provide: ConfigService,
        useValue: { get: jest.fn().mockReturnValue('test-value') },
      },
    ],
  }).compile();
  return moduleRef.get(GoogleCalendarService);
}

// Helper: BRT (YYYY-MM-DD HH:MM) → ISO UTC string.
function brtIso(date: string, time: string): string {
  return new Date(Date.parse(`${date}T${time}:00-03:00`)).toISOString();
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('getAuthUrl — opaque one-time OAuth state', () => {
  it('passes the server-generated opaque state to Google verbatim', async () => {
    const svc = await build();
    mockGenerateAuthUrl.mockReturnValue('https://accounts.example/authorize');
    expect(svc.getAuthUrl('opaque-random-state')).toBe(
      'https://accounts.example/authorize',
    );
    expect(mockGenerateAuthUrl).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'opaque-random-state' }),
    );
  });

  it('requests offline access so a worker can sync after the browser closes', async () => {
    const svc = await build();
    mockGenerateAuthUrl.mockReturnValue('url');
    svc.getAuthUrl('state');
    expect(mockGenerateAuthUrl).toHaveBeenCalledWith(
      expect.objectContaining({ access_type: 'offline' }),
    );
  });

  it('never serializes tenant or professional identifiers itself', async () => {
    const svc = await build();
    mockGenerateAuthUrl.mockReturnValue('url');
    svc.getAuthUrl('random-handle-only');
    const state = mockGenerateAuthUrl.mock.calls[0][0].state;
    expect(state).toBe('random-handle-only');
    expect(state).not.toContain('tenant');
    expect(state).not.toContain('professional');
  });
});

describe('getAvailableSlots — FreeBusy overlap math (cat 05 sc101/102/103/116/119/121/126)', () => {
  // BRT business hours: 08:00–18:00. Default duration 30min → 20 candidate slots/day.
  const TOKEN = 'access';
  const REFRESH = 'refresh';
  const CAL_ID = 'primary';

  // Pin "now" before business start so the 5-min lead filter does not eat slots.
  // 2026-07-15 04:00 BRT == 2026-07-15 07:00 UTC.
  const FAKE_NOW_ISO = '2026-07-15T07:00:00.000Z';

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(FAKE_NOW_ISO));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('sc101: returns all 20 slots when calendar reports no busy blocks', async () => {
    mockFreebusyQuery.mockResolvedValue({
      data: { calendars: { [CAL_ID]: { busy: [] } } },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
    );

    // 08:00–18:00 BRT step 30min → 20 slots.
    expect(slots).toHaveLength(20);
    expect(slots[0]).toBe(brtIso('2026-07-15', '08:00'));
    expect(slots[slots.length - 1]).toBe(brtIso('2026-07-15', '17:30'));
  });

  it('sc102: a single opaque busy block removes only the overlapping slots', async () => {
    // Busy 10:00–11:00 BRT — should knock out 10:00 and 10:30 only.
    mockFreebusyQuery.mockResolvedValue({
      data: {
        calendars: {
          [CAL_ID]: {
            busy: [
              {
                start: brtIso('2026-07-15', '10:00'),
                end: brtIso('2026-07-15', '11:00'),
              },
            ],
          },
        },
      },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
    );

    expect(slots).toHaveLength(18);
    expect(slots).not.toContain(brtIso('2026-07-15', '10:00'));
    expect(slots).not.toContain(brtIso('2026-07-15', '10:30'));
    expect(slots).toContain(brtIso('2026-07-15', '09:30')); // ends at 10:00 — does not overlap (slotEnd > b.start? 10:00 > 10:00 = false)
    expect(slots).toContain(brtIso('2026-07-15', '11:00')); // starts at end-of-busy — does not overlap
  });

  it('sc103: an all-day busy block leaves zero slots', async () => {
    mockFreebusyQuery.mockResolvedValue({
      data: {
        calendars: {
          [CAL_ID]: {
            busy: [
              {
                start: brtIso('2026-07-15', '00:00'),
                end: brtIso('2026-07-16', '00:00'),
              },
            ],
          },
        },
      },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
    );
    expect(slots).toEqual([]);
  });

  it('sc116/sc121: external blocks (lunch + personal) reduce slots regardless of source', async () => {
    // Models a personal block 12:00–13:00 and an external meeting 15:30–16:15.
    // 15:30–16:15 overlaps 15:30 and 16:00 slots (both touch the busy window).
    mockFreebusyQuery.mockResolvedValue({
      data: {
        calendars: {
          [CAL_ID]: {
            busy: [
              {
                start: brtIso('2026-07-15', '12:00'),
                end: brtIso('2026-07-15', '13:00'),
              },
              {
                start: brtIso('2026-07-15', '15:30'),
                end: brtIso('2026-07-15', '16:15'),
              },
            ],
          },
        },
      },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
    );

    expect(slots).not.toContain(brtIso('2026-07-15', '12:00'));
    expect(slots).not.toContain(brtIso('2026-07-15', '12:30'));
    expect(slots).not.toContain(brtIso('2026-07-15', '15:30'));
    expect(slots).not.toContain(brtIso('2026-07-15', '16:00'));
    // 16:30 starts after the 16:15 busy end → free.
    expect(slots).toContain(brtIso('2026-07-15', '16:30'));
  });

  it('sc102 detail: a busy block that overlaps a slot mid-way blocks that slot', async () => {
    // Busy 10:15–10:45 — entirely inside the 10:00 slot and 10:30 slot, blocks both.
    mockFreebusyQuery.mockResolvedValue({
      data: {
        calendars: {
          [CAL_ID]: {
            busy: [
              {
                start: brtIso('2026-07-15', '10:15'),
                end: brtIso('2026-07-15', '10:45'),
              },
            ],
          },
        },
      },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
    );

    expect(slots).not.toContain(brtIso('2026-07-15', '10:00'));
    expect(slots).not.toContain(brtIso('2026-07-15', '10:30'));
    expect(slots).toContain(brtIso('2026-07-15', '11:00'));
  });

  it('sc119: events outside business hours (07:00 BRT) do not impact slot generation', async () => {
    // Busy 06:00–07:30 BRT — fully outside business hours, no slot should be affected.
    mockFreebusyQuery.mockResolvedValue({
      data: {
        calendars: {
          [CAL_ID]: {
            busy: [
              {
                start: brtIso('2026-07-15', '06:00'),
                end: brtIso('2026-07-15', '07:30'),
              },
            ],
          },
        },
      },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
    );

    expect(slots).toHaveLength(20);
  });

  it('sc122: events after 18:00 BRT do not impact slot generation (business ends 18:00)', async () => {
    mockFreebusyQuery.mockResolvedValue({
      data: {
        calendars: {
          [CAL_ID]: {
            busy: [
              {
                start: brtIso('2026-07-15', '18:00'),
                end: brtIso('2026-07-15', '20:00'),
              },
            ],
          },
        },
      },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
    );
    expect(slots).toHaveLength(20);
  });

  it('filters out past slots using 5-min lead time (today)', async () => {
    // Now = 09:55 BRT (12:55 UTC) → first allowed slot is 10:00 BRT (cur >= now + 5min).
    jest.setSystemTime(new Date(brtIso('2026-07-15', '09:55')));
    mockFreebusyQuery.mockResolvedValue({
      data: { calendars: { [CAL_ID]: { busy: [] } } },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
    );

    expect(slots[0]).toBe(brtIso('2026-07-15', '10:00'));
    expect(slots).not.toContain(brtIso('2026-07-15', '09:30'));
    expect(slots).not.toContain(brtIso('2026-07-15', '08:00'));
  });

  it('supports custom duration (60min → 10 slots, lunch-busy still respected)', async () => {
    mockFreebusyQuery.mockResolvedValue({
      data: {
        calendars: {
          [CAL_ID]: {
            busy: [
              {
                start: brtIso('2026-07-15', '12:00'),
                end: brtIso('2026-07-15', '13:00'),
              },
            ],
          },
        },
      },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
      60,
    );

    // 08:00–18:00 BRT step 60min → 10 slots minus 12:00 → 9.
    expect(slots).toHaveLength(9);
    expect(slots).not.toContain(brtIso('2026-07-15', '12:00'));
    expect(slots).toContain(brtIso('2026-07-15', '13:00'));
  });

  it('sc126: response is a flat list of ISO strings — never includes event titles or attendees', async () => {
    // Even if Google returned extra metadata, we only read .busy[].start/.end.
    mockFreebusyQuery.mockResolvedValue({
      data: {
        calendars: {
          [CAL_ID]: {
            busy: [
              {
                start: brtIso('2026-07-15', '10:00'),
                end: brtIso('2026-07-15', '11:00'),
              },
            ],
            // hypothetical leaked field — must NOT surface
            events: [
              { summary: 'Reunião confidencial', attendees: ['ceo@x.com'] },
            ],
          },
        },
      },
    });
    const svc = await build();
    const slots = await svc.getAvailableSlots(
      TOKEN,
      REFRESH,
      CAL_ID,
      '2026-07-15',
    );

    expect(Array.isArray(slots)).toBe(true);
    slots.forEach((s) => {
      expect(typeof s).toBe('string');
      expect(s).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    });
  });

  it('passes BRT timezone explicitly to the FreeBusy query (sc120 timezone safety)', async () => {
    mockFreebusyQuery.mockResolvedValue({
      data: { calendars: { [CAL_ID]: { busy: [] } } },
    });
    const svc = await build();
    await svc.getAvailableSlots(TOKEN, REFRESH, CAL_ID, '2026-07-15');

    expect(mockFreebusyQuery).toHaveBeenCalledTimes(1);
    const req = mockFreebusyQuery.mock.calls[0][0];
    expect(req.requestBody.timeZone).toBe('America/Sao_Paulo');
    expect(req.requestBody.timeMin).toBe(brtIso('2026-07-15', '08:00'));
    expect(req.requestBody.timeMax).toBe(brtIso('2026-07-15', '18:00'));
    expect(req.requestBody.items).toEqual([{ id: CAL_ID }]);
  });
});

describe('refreshIfNeeded — token lifecycle (cat 05 sc117)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-07-15T12:00:00.000Z'));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns {status: fresh} when token is still valid (expiry > now + 60s lead)', async () => {
    const svc = await build();
    const futureExpiry = Date.now() + 10 * 60_000; // 10 minutes away
    const result = await svc.refreshIfNeeded(
      'current-access',
      'refresh',
      futureExpiry,
    );

    expect(result).toEqual({ status: 'fresh' });
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
  });

  it('returns {status: refreshed, ...} when expiry is within the 60s lead window', async () => {
    const newExpiry = Date.now() + 30 * 60_000;
    mockRefreshAccessToken.mockResolvedValue({
      credentials: { access_token: 'refreshed-access', expiry_date: newExpiry },
    });
    const svc = await build();

    // Within lead window: expiry = now + 30s.
    const result = await svc.refreshIfNeeded(
      'stale-access',
      'refresh',
      Date.now() + 30_000,
    );

    expect(result).toEqual({
      status: 'refreshed',
      accessToken: 'refreshed-access',
      expiry: newExpiry,
    });
    expect(mockSetCredentials).toHaveBeenCalledWith({
      refresh_token: 'refresh',
    });
  });

  it('refreshes when expiry is 0 (sentinel for "unknown")', async () => {
    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'new-access',
        expiry_date: Date.now() + 60 * 60_000,
      },
    });
    const svc = await build();
    const result = await svc.refreshIfNeeded('stale', 'refresh', 0);

    expect(result.status).toBe('refreshed');
    if (result.status === 'refreshed')
      expect(result.accessToken).toBe('new-access');
  });

  it('returns {status: failed, error} when refresh throws (does NOT bubble the error)', async () => {
    mockRefreshAccessToken.mockRejectedValue(new Error('invalid_grant'));
    const svc = await build();
    const result = await svc.refreshIfNeeded(
      'stale',
      'bad-refresh',
      Date.now() - 1000,
    );

    expect(result.status).toBe('failed');
    if (result.status === 'failed')
      expect(result.error).toMatch(/invalid_grant/);
  });

  it('falls back to old access_token when refresh response omits access_token', async () => {
    mockRefreshAccessToken.mockResolvedValue({
      credentials: { expiry_date: Date.now() + 60_000 },
    });
    const svc = await build();
    const result = await svc.refreshIfNeeded('old-access', 'refresh', 0);
    expect(result.status).toBe('refreshed');
    if (result.status === 'refreshed')
      expect(result.accessToken).toBe('old-access');
  });
});

describe('createEvent — duration math + payload shape (regression for sc104/sc108)', () => {
  it('uses the default 30-min duration when not provided', async () => {
    mockEventsInsert.mockResolvedValue({
      data: { id: 'evt-1', htmlLink: 'https://x' },
    });
    const svc = await build();
    await svc.createEvent('a', 'r', 'cal', {
      title: 'Consulta',
      startsAt: brtIso('2026-07-15', '10:00'),
    });

    const req = mockEventsInsert.mock.calls[0][0];
    expect(req.requestBody.start).toEqual({
      dateTime: brtIso('2026-07-15', '10:00'),
      timeZone: 'America/Sao_Paulo',
    });
    expect(req.requestBody.end).toEqual({
      dateTime: brtIso('2026-07-15', '10:30'),
      timeZone: 'America/Sao_Paulo',
    });
  });

  it('respects custom durationMins', async () => {
    mockEventsInsert.mockResolvedValue({ data: { id: 'evt-2', htmlLink: '' } });
    const svc = await build();
    await svc.createEvent('a', 'r', 'cal', {
      title: 'X',
      startsAt: brtIso('2026-07-15', '14:00'),
      durationMins: 45,
    });

    const req = mockEventsInsert.mock.calls[0][0];
    expect(req.requestBody.end.dateTime).toBe(brtIso('2026-07-15', '14:45'));
  });

  it('uses contactName as description when no explicit description is passed', async () => {
    mockEventsInsert.mockResolvedValue({ data: { id: 'evt-3', htmlLink: '' } });
    const svc = await build();
    await svc.createEvent('a', 'r', 'cal', {
      title: 'X',
      startsAt: brtIso('2026-07-15', '10:00'),
      contactName: 'João',
    });

    expect(mockEventsInsert.mock.calls[0][0].requestBody.description).toBe(
      'Paciente: João',
    );
  });

  it('uses the caller-supplied deterministic id and ownership marker', async () => {
    mockEventsInsert.mockResolvedValue({
      data: { id: 'aivpevent1', htmlLink: 'https://x/event' },
    });
    const svc = await build();
    await svc.createEvent('a', 'r', 'cal', {
      title: 'Consulta',
      startsAt: brtIso('2026-07-15', '10:00'),
      externalId: 'aivpevent1',
    });

    expect(mockEventsInsert.mock.calls[0][0].requestBody).toEqual(
      expect.objectContaining({
        id: 'aivpevent1',
        extendedProperties: {
          private: expect.objectContaining({ platformEventId: 'aivpevent1' }),
        },
      }),
    );
  });

  it('treats a 409 with the same ownership marker as an idempotent replay', async () => {
    mockEventsInsert.mockRejectedValue({ code: 409 });
    mockEventsGet.mockResolvedValue({
      data: {
        id: 'aivpevent1',
        htmlLink: 'https://x/already-created',
        extendedProperties: {
          private: { platformEventId: 'aivpevent1' },
        },
      },
    });
    const svc = await build();

    await expect(
      svc.createEvent('a', 'r', 'cal', {
        title: 'Consulta',
        startsAt: brtIso('2026-07-15', '10:00'),
        externalId: 'aivpevent1',
      }),
    ).resolves.toEqual({
      googleEventId: 'aivpevent1',
      htmlLink: 'https://x/already-created',
    });
    expect(mockEventsInsert).toHaveBeenCalledTimes(1);
    expect(mockEventsGet).toHaveBeenCalledWith({
      calendarId: 'cal',
      eventId: 'aivpevent1',
    });
  });

  it('rejects a deterministic-id collision not owned by this platform event', async () => {
    mockEventsInsert.mockRejectedValue({ code: 409 });
    mockEventsGet.mockResolvedValue({
      data: {
        id: 'aivpevent1',
        extendedProperties: { private: { platformEventId: 'different' } },
      },
    });
    const svc = await build();

    await expect(
      svc.createEvent('a', 'r', 'cal', {
        title: 'Consulta',
        startsAt: brtIso('2026-07-15', '10:00'),
        externalId: 'aivpevent1',
      }),
    ).rejects.toMatchObject({ code: 409 });
  });
});

describe('deleteEvent — idempotent external compensation', () => {
  it.each([404, 410])('treats HTTP %s as already deleted', async (code) => {
    mockEventsDelete.mockRejectedValue({ code });
    const svc = await build();
    await expect(
      svc.deleteEvent('a', 'r', 'cal', 'aivpevent1'),
    ).resolves.toBeUndefined();
  });

  it('preserves other provider failures for the durable outbox retry', async () => {
    mockEventsDelete.mockRejectedValue({ code: 503 });
    const svc = await build();
    await expect(
      svc.deleteEvent('a', 'r', 'cal', 'aivpevent1'),
    ).rejects.toMatchObject({ code: 503 });
  });
});

describe('authoritative event reads and incremental sync', () => {
  it('returns detailed busy intervals and ignores transparent/deleted events', async () => {
    mockEventsList.mockResolvedValue({
      data: {
        items: [
          {
            id: 'patient-event',
            status: 'confirmed',
            start: { dateTime: '2026-08-10T10:00:00-03:00' },
            end: { dateTime: '2026-08-10T10:30:00-03:00' },
            extendedProperties: {
              private: { platformEventId: 'event-row-id' },
            },
          },
          {
            id: 'personal-all-day',
            status: 'confirmed',
            visibility: 'private',
            start: { date: '2026-08-11' },
            end: { date: '2026-08-12' },
          },
          {
            id: 'transparent',
            status: 'confirmed',
            transparency: 'transparent',
            start: { dateTime: '2026-08-10T11:00:00-03:00' },
            end: { dateTime: '2026-08-10T11:30:00-03:00' },
          },
          { id: 'deleted', status: 'cancelled' },
        ],
      },
    });
    const svc = await build();

    const busy = await svc.getBusyIntervals(
      'access',
      'refresh',
      'primary',
      '2026-08-10T00:00:00.000Z',
      '2026-08-13T00:00:00.000Z',
    );

    expect(busy).toEqual([
      expect.objectContaining({
        googleEventId: 'patient-event',
        platformEventId: 'event-row-id',
      }),
      expect.objectContaining({ googleEventId: 'personal-all-day' }),
    ]);
  });

  it('uses a sync token without mixing timeMin and redacts private titles', async () => {
    mockEventsList.mockResolvedValue({
      data: {
        items: [
          {
            id: 'private-1',
            status: 'confirmed',
            visibility: 'private',
            summary: 'Assunto pessoal sensivel',
            start: { dateTime: '2026-08-10T10:00:00-03:00' },
            end: { dateTime: '2026-08-10T11:00:00-03:00' },
          },
          { id: 'deleted-1', status: 'cancelled' },
        ],
        nextSyncToken: 'next-sync-token',
      },
    });
    const svc = await build();

    const page = await svc.listEventChanges('a', 'r', 'primary', {
      syncToken: 'current-sync-token',
      initialTimeMin: '2026-01-01T00:00:00.000Z',
    });

    expect(mockEventsList).toHaveBeenCalledWith(
      expect.objectContaining({
        syncToken: 'current-sync-token',
        showDeleted: true,
      }),
    );
    expect(mockEventsList.mock.calls[0][0]).not.toHaveProperty('timeMin');
    expect(page.nextSyncToken).toBe('next-sync-token');
    expect(page.items[0]).toMatchObject({
      googleEventId: 'private-1',
      privateEvent: true,
      displayTitle: 'Ocupado no Google',
    });
    expect(page.items[1]).toMatchObject({
      googleEventId: 'deleted-1',
      status: 'cancelled',
    });
  });

  it('registers an authenticated HTTPS watch with a bounded TTL', async () => {
    mockEventsWatch.mockResolvedValue({
      data: { resourceId: 'resource-1', expiration: '1780000000000' },
    });
    const svc = await build();

    const watch = await svc.watchEvents('a', 'r', 'primary', {
      channelId: 'channel-1',
      address: 'https://calendar.example.test/notifications',
      token: 'opaque-secret-token',
      ttlSeconds: 604800,
    });

    expect(mockEventsWatch).toHaveBeenCalledWith({
      calendarId: 'primary',
      requestBody: {
        id: 'channel-1',
        type: 'web_hook',
        address: 'https://calendar.example.test/notifications',
        token: 'opaque-secret-token',
        params: { ttl: '604800' },
      },
    });
    expect(watch).toEqual({
      resourceId: 'resource-1',
      expiresAt: new Date(1780000000000),
    });
  });
});
