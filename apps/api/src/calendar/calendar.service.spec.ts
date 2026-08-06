/**
 * CalendarService specs — covering the disconnectedAt stamp flow.
 *
 * When refreshIfNeeded returns {status: 'failed'} (revoked refresh_token / invalid_grant)
 * we must stamp metadata.googleCalendar.disconnectedAt so the bot can refuse to offer
 * slots from this professional and the operator sees the calendar as offline in the UI.
 *
 * The stamp must NOT fire when refresh returns {status: 'fresh'} (just valid) or
 * {status: 'refreshed'} (successful refresh). saveGoogleTokens* paths must also clear
 * the stamp on reconnect so we don't keep a stale flag indefinitely.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { CalendarService } from './calendar.service';
import { GoogleCalendarService } from './google-calendar.service';
import { PrismaService } from '../prisma/prisma.service';

interface MockPrisma {
  tenant: { findUnique: jest.Mock; update: jest.Mock };
  professional: {
    findFirst: jest.Mock;
    findUnique: jest.Mock;
    update: jest.Mock;
  };
  googleCalendarConnection: {
    findFirst: jest.Mock;
    update: jest.Mock;
    create: jest.Mock;
  };
  $transaction: jest.Mock;
}

function buildPrismaMock(): MockPrisma {
  const prisma = {
    tenant: { findUnique: jest.fn(), update: jest.fn() },
    professional: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    googleCalendarConnection: {
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
      create: jest.fn().mockResolvedValue({
        id: 'connection-1',
        status: 'REQUIRES_FULL_SYNC',
        calendarId: 'cal-1',
        calendarName: 'Primary',
        connectedEmail: null,
        lastSyncedAt: null,
        watchExpiresAt: null,
      }),
    },
    $transaction: jest.fn(),
  };
  prisma.$transaction.mockImplementation(async (work: any) => work(prisma));
  return prisma;
}

interface MockGoogle {
  refreshIfNeeded: jest.Mock;
  listCalendars: jest.Mock;
}

function buildGoogleMock(): MockGoogle {
  return {
    refreshIfNeeded: jest.fn(),
    listCalendars: jest.fn(),
  };
}

async function build(
  prisma: MockPrisma,
  google: MockGoogle,
): Promise<CalendarService> {
  const mod: TestingModule = await Test.createTestingModule({
    providers: [
      CalendarService,
      { provide: PrismaService, useValue: prisma },
      { provide: GoogleCalendarService, useValue: google },
    ],
  }).compile();
  return mod.get(CalendarService);
}

const TENANT_ID = 'tenant-1';
const PRO_ID = 'pro-1';
const FAKE_NOW_ISO = '2026-07-15T12:00:00.000Z';

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date(FAKE_NOW_ISO));
});
afterEach(() => {
  jest.useRealTimers();
});

describe('CalendarService — disconnectedAt stamp on refresh failure', () => {
  it('classifies missing Calendar credentials as a permanent outbox failure', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      metadata: { calendarProvider: 'google' },
    });

    const svc = await build(prisma, google);
    await expect(
      svc.createGoogleEvent(TENANT_ID, {
        title: 'Consulta',
        startsAt: '2035-07-16T13:00:00.000Z',
        externalId: 'aivptest',
      }),
    ).rejects.toMatchObject({
      name: 'GoogleCalendarSyncError',
      op: 'create',
      retryable: false,
    });

    expect(google.refreshIfNeeded).not.toHaveBeenCalled();
  });

  it('listGoogleCalendars stamps tenant.metadata.googleCalendar.disconnectedAt when refresh fails', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'stale',
          refreshToken: 'revoked',
          tokenExpiry: Date.now() - 1000, // expired so refresh is attempted
          calendarId: 'cal-1',
        },
      },
    });
    google.refreshIfNeeded.mockResolvedValue({
      status: 'failed',
      error: 'invalid_grant',
    });

    const svc = await build(prisma, google);
    await expect(svc.listGoogleCalendars(TENANT_ID)).rejects.toThrow(
      /desconectado/,
    );

    expect(prisma.tenant.update).toHaveBeenCalledTimes(1);
    const updateArg = prisma.tenant.update.mock.calls[0][0];
    expect(updateArg.where).toEqual({ id: TENANT_ID });
    expect(updateArg.data.metadata.googleCalendar.disconnectedAt).toBe(
      FAKE_NOW_ISO,
    );
    expect(updateArg.data.metadata.googleCalendar.disconnectedReason).toBe(
      'refresh_failed',
    );
    // Tokens kept in place (operator still sees them in the dashboard UI).
    expect(updateArg.data.metadata.googleCalendar.accessToken).toBe('stale');
    expect(updateArg.data.metadata.googleCalendar.refreshToken).toBe('revoked');
    expect(google.listCalendars).not.toHaveBeenCalled();
  });

  it('listGoogleCalendars does NOT stamp when refresh succeeds', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'stale',
          refreshToken: 'rt',
          tokenExpiry: Date.now() - 1000,
        },
      },
    });
    google.refreshIfNeeded.mockResolvedValue({
      status: 'refreshed',
      accessToken: 'new',
      expiry: Date.now() + 3600_000,
    });
    google.listCalendars.mockResolvedValue([
      { id: 'cal-1', name: 'Primary', primary: true },
    ]);

    const svc = await build(prisma, google);
    await svc.listGoogleCalendars(TENANT_ID);

    const updated =
      prisma.tenant.update.mock.calls[0][0].data.metadata.googleCalendar;
    expect(updated.accessToken).toBe('new');
    expect(updated.disconnectedAt).toBeUndefined();
  });

  it('listGoogleCalendars does NOT stamp or update when token is still fresh', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'good',
          refreshToken: 'rt',
          tokenExpiry: Date.now() + 3600_000,
        },
      },
    });
    google.refreshIfNeeded.mockResolvedValue({ status: 'fresh' });
    google.listCalendars.mockResolvedValue([]);

    const svc = await build(prisma, google);
    await svc.listGoogleCalendars(TENANT_ID);

    expect(prisma.tenant.update).not.toHaveBeenCalled();
    expect(google.listCalendars).toHaveBeenCalled();
  });

  it('getGoogleTokensFor stamps professional metadata + throws when professional refresh fails', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findFirst.mockResolvedValue({
      id: PRO_ID,
      tenantId: TENANT_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'stale-pro',
          refreshToken: 'revoked-pro',
          tokenExpiry: Date.now() - 1000,
          calendarId: 'pro-cal',
        },
      },
    });
    google.refreshIfNeeded.mockResolvedValue({
      status: 'failed',
      error: 'invalid_grant',
    });

    const svc = await build(prisma, google);
    await expect(svc.getGoogleTokensFor(TENANT_ID, PRO_ID)).rejects.toThrow(
      /desconectado/,
    );

    expect(prisma.professional.update).toHaveBeenCalledTimes(1);
    const updateArg = prisma.professional.update.mock.calls[0][0];
    expect(updateArg.where).toEqual({ id: PRO_ID });
    expect(updateArg.data.metadata.googleCalendar.disconnectedAt).toBe(
      FAKE_NOW_ISO,
    );
    expect(updateArg.data.metadata.googleCalendar.disconnectedReason).toBe(
      'refresh_failed',
    );
    // Tenant fallback was NOT attempted — failure is a hard stop.
    expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a professional outside the tenant before resolving any Calendar credentials', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findFirst.mockResolvedValue(null);

    const svc = await build(prisma, google);
    await expect(
      svc.getGoogleTokensFor(TENANT_ID, 'professional-from-other-tenant'),
    ).rejects.toThrow('Profissional não encontrado');

    expect(prisma.professional.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'professional-from-other-tenant',
        tenantId: TENANT_ID,
      },
    });
    expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
    expect(google.refreshIfNeeded).not.toHaveBeenCalled();
  });
});

describe('CalendarService — professionalHasGoogleCalendar honors disconnectedAt', () => {
  it('returns false when disconnectedAt is set, even with full tokens', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findFirst.mockResolvedValue({
      tenantId: TENANT_ID,
      id: PRO_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'tok',
          refreshToken: 'rt',
          calendarId: 'cal',
          disconnectedAt: '2026-07-14T10:00:00.000Z',
          disconnectedReason: 'refresh_failed',
        },
      },
    });
    const svc = await build(prisma, google);
    await expect(svc.professionalHasGoogleCalendar(PRO_ID)).resolves.toBe(
      false,
    );
  });

  it('returns true for healthy connection (no disconnectedAt)', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findUnique.mockResolvedValue({
      tenantId: TENANT_ID,
      id: PRO_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'tok',
          refreshToken: 'rt',
          calendarId: 'cal',
        },
      },
    });
    const svc = await build(prisma, google);
    await expect(svc.professionalHasGoogleCalendar(PRO_ID)).resolves.toBe(true);
  });
});

describe('CalendarService — Google authority is fail-closed', () => {
  it('rejects a previously connected professional calendar after disconnect', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findFirst.mockResolvedValue({
      id: PRO_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'tok',
          refreshToken: 'rt',
          calendarId: 'cal',
          disconnectedAt: '2026-07-14T10:00:00.000Z',
        },
      },
    });
    const svc = await build(prisma, google);

    await expect(
      svc.shouldMirrorToGoogle(TENANT_ID, PRO_ID),
    ).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({
        code: 'PROFESSIONAL_GOOGLE_CALENDAR_DISCONNECTED',
      }),
    });
    expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
  });

  it('uses a healthy professional calendar without falling through to tenant configuration', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findFirst.mockResolvedValue({
      id: PRO_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'tok',
          refreshToken: 'rt',
          calendarId: 'cal',
        },
      },
    });
    const svc = await build(prisma, google);

    await expect(svc.shouldMirrorToGoogle(TENANT_ID, PRO_ID)).resolves.toBe(
      true,
    );
    expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
  });

  it('rejects tenant Google mode when its credentials are unavailable', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      metadata: { calendarProvider: 'google', googleCalendar: {} },
    });
    const svc = await build(prisma, google);

    await expect(svc.shouldMirrorToGoogle(TENANT_ID)).rejects.toMatchObject({
      status: 503,
      response: expect.objectContaining({
        code: 'TENANT_GOOGLE_CALENDAR_UNAVAILABLE',
      }),
    });
  });
});

describe('CalendarService — isProfessionalCalendarDisconnected', () => {
  it('returns true when tokens exist AND disconnectedAt is set', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findUnique.mockResolvedValue({
      id: PRO_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'tok',
          refreshToken: 'rt',
          calendarId: 'cal',
          disconnectedAt: '2026-07-14T10:00:00.000Z',
        },
      },
    });
    const svc = await build(prisma, google);
    await expect(svc.isProfessionalCalendarDisconnected(PRO_ID)).resolves.toBe(
      true,
    );
  });

  it('returns false when never connected (no accessToken)', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findUnique.mockResolvedValue({
      id: PRO_ID,
      metadata: {},
    });
    const svc = await build(prisma, google);
    await expect(svc.isProfessionalCalendarDisconnected(PRO_ID)).resolves.toBe(
      false,
    );
  });

  it('returns false for a healthy connection (no disconnectedAt)', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findUnique.mockResolvedValue({
      id: PRO_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'tok',
          refreshToken: 'rt',
          calendarId: 'cal',
        },
      },
    });
    const svc = await build(prisma, google);
    await expect(svc.isProfessionalCalendarDisconnected(PRO_ID)).resolves.toBe(
      false,
    );
  });
});

describe('CalendarService — saveGoogleTokens clears stale disconnectedAt on reconnect', () => {
  it('saveGoogleTokens strips disconnectedAt + disconnectedReason from existing metadata', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'old',
          refreshToken: 'old-rt',
          calendarId: 'cal-1',
          calendarName: 'Primary',
          disconnectedAt: '2026-07-14T10:00:00.000Z',
          disconnectedReason: 'refresh_failed',
        },
      },
    });
    const svc = await build(prisma, google);
    await svc.saveGoogleTokens(TENANT_ID, {
      accessToken: 'new',
      refreshToken: 'new-rt',
      expiry: 999,
    });

    const updated =
      prisma.tenant.update.mock.calls[0][0].data.metadata.googleCalendar;
    expect(updated.accessToken).toBe('new');
    expect(updated.refreshToken).toBe('new-rt');
    // Stamp cleared so professionalHasGoogleCalendar / bot start trusting again.
    expect(updated.disconnectedAt).toBeUndefined();
    expect(updated.disconnectedReason).toBeUndefined();
    // Existing calendarId preserved.
    expect(updated.calendarId).toBe('cal-1');
  });
});

describe('CalendarService — getProfessionalCalendarStatus exposes disconnect info', () => {
  it('returns disconnectedAt/Reason and connected=false when stamped', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findFirst.mockResolvedValue({
      tenantId: TENANT_ID,
      id: PRO_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'tok',
          refreshToken: 'rt',
          calendarId: 'cal',
          disconnectedAt: '2026-07-14T10:00:00.000Z',
          disconnectedReason: 'refresh_failed',
        },
      },
    });
    const svc = await build(prisma, google);
    const status = await svc.getProfessionalCalendarStatus(TENANT_ID, PRO_ID);
    expect(status.connected).toBe(false);
    expect(status.disconnectedAt).toBe('2026-07-14T10:00:00.000Z');
    expect(status.disconnectedReason).toBe('refresh_failed');
  });

  it('returns connected=true and no stamp when healthy', async () => {
    const prisma = buildPrismaMock();
    const google = buildGoogleMock();
    prisma.professional.findFirst.mockResolvedValue({
      tenantId: TENANT_ID,
      id: PRO_ID,
      metadata: {
        googleCalendar: {
          accessToken: 'tok',
          refreshToken: 'rt',
          calendarId: 'cal',
        },
      },
    });
    const svc = await build(prisma, google);
    const status = await svc.getProfessionalCalendarStatus(TENANT_ID, PRO_ID);
    expect(status.connected).toBe(true);
    expect(status.disconnectedAt).toBeNull();
    expect(status.disconnectedReason).toBeNull();
  });
});
