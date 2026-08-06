import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { safeErrorSummary } from '../common/security/safe-error';
import { GoogleCalendarService } from './google-calendar.service';
import { CalendarProvider, GoogleCalendarConfig } from './calendar.types';
import { GoogleBusyInterval } from './calendar.types';

/**
 * Typed provider failure consumed by the durable Calendar outbox. The domain
 * mutation is already committed in PostgreSQL; retryability decides whether
 * the command remains pending or becomes an explicit terminal failure.
 */
export class GoogleCalendarSyncError extends Error {
  constructor(
    public readonly op: 'create' | 'update' | 'delete' | 'read',
    message: string,
    public readonly statusCode?: number,
    public readonly retryable = statusCode === undefined ||
      statusCode === 408 ||
      statusCode === 429 ||
      statusCode >= 500,
  ) {
    super(message);
    this.name = 'GoogleCalendarSyncError';
  }
}

class CalendarConfigurationError extends Error {
  readonly retryable = false;

  constructor(message: string) {
    super(message);
    this.name = 'CalendarConfigurationError';
  }
}

interface ProfessionalMeta {
  googleCalendar?: GoogleCalendarConfig & { connectedEmail?: string };
  googleCalendarId?: string;
  [key: string]: unknown;
}

interface TenantMeta {
  calendarProvider?: CalendarProvider;
  googleCalendar?: GoogleCalendarConfig;
  [key: string]: unknown;
}

@Injectable()
export class CalendarService {
  private readonly logger = new Logger(CalendarService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly google: GoogleCalendarService,
  ) {}

  private async getMeta(
    tenantId: string,
  ): Promise<{ tenant: { id: string }; meta: TenantMeta }> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
    });
    if (!tenant) throw new NotFoundException('Tenant não encontrado');
    return { tenant, meta: (tenant.metadata ?? {}) as TenantMeta };
  }

  private async saveMeta(tenantId: string, meta: TenantMeta): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { metadata: JSON.parse(JSON.stringify(meta)) },
    });
  }

  async getStatus(tenantId: string) {
    const { meta } = await this.getMeta(tenantId);
    const gc = meta.googleCalendar ?? {};
    const connection =
      gc.calendarId && gc.accessToken && gc.refreshToken && !gc.disconnectedAt
        ? await this.upsertConnection({
            tenantId,
            calendarId: gc.calendarId,
            calendarName: gc.calendarName,
            connectedEmail: gc.connectedEmail,
          })
        : null;
    return {
      provider: meta.calendarProvider ?? 'internal',
      google: {
        connected: !!(gc.accessToken && gc.refreshToken),
        calendarId: gc.calendarId ?? null,
        calendarName: gc.calendarName ?? null,
        connectedAt: gc.connectedAt ?? null,
        connectedEmail: gc.connectedEmail ?? null,
        syncStatus: connection?.status ?? null,
        lastSyncedAt: connection?.lastSyncedAt?.toISOString() ?? null,
        watchExpiresAt: connection?.watchExpiresAt?.toISOString() ?? null,
        syncHealthy:
          connection?.status === 'ACTIVE' &&
          !!connection.lastSyncedAt &&
          Date.now() - connection.lastSyncedAt.getTime() < 2 * 60_000,
      },
    };
  }

  async setProvider(
    tenantId: string,
    provider: CalendarProvider,
  ): Promise<void> {
    const { meta } = await this.getMeta(tenantId);
    await this.saveMeta(tenantId, { ...meta, calendarProvider: provider });
  }

  async saveGoogleTokens(
    tenantId: string,
    tokens: {
      accessToken: string;
      refreshToken: string;
      expiry: number;
      email?: string;
    },
  ): Promise<void> {
    const { meta } = await this.getMeta(tenantId);
    const existing = meta.googleCalendar ?? {};
    // Strip any disconnectedAt/Reason stamp — the operator just reconnected.
    const rest = { ...existing };
    delete rest.disconnectedAt;
    delete rest.disconnectedReason;
    await this.saveMeta(tenantId, {
      ...meta,
      googleCalendar: {
        ...rest,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenExpiry: tokens.expiry,
        connectedAt: new Date().toISOString(),
        connectedEmail: tokens.email ?? existing.connectedEmail,
      },
    });
    if (existing.calendarId) {
      await this.upsertConnection({
        tenantId,
        calendarId: existing.calendarId,
        calendarName: existing.calendarName,
        connectedEmail: tokens.email ?? existing.connectedEmail,
      });
    }
  }

  async listGoogleCalendars(tenantId: string) {
    const { meta } = await this.getMeta(tenantId);
    const gc = meta.googleCalendar;
    if (!gc?.accessToken || !gc?.refreshToken)
      throw new NotFoundException('Google Calendar não conectado');
    const refreshed = await this.google.refreshIfNeeded(
      gc.accessToken,
      gc.refreshToken,
      gc.tokenExpiry ?? 0,
    );
    if (refreshed.status === 'refreshed') {
      await this.saveMeta(tenantId, {
        ...meta,
        googleCalendar: {
          ...gc,
          accessToken: refreshed.accessToken,
          tokenExpiry: refreshed.expiry,
        },
      });
      gc.accessToken = refreshed.accessToken;
    } else if (refreshed.status === 'failed') {
      await this.stampTenantDisconnected(tenantId, meta, gc, refreshed.error);
      throw new NotFoundException(
        'Google Calendar desconectado — reconecte a conta.',
      );
    }
    return this.google.listCalendars(gc.accessToken, gc.refreshToken);
  }

  async setGoogleCalendar(
    tenantId: string,
    calendarId: string,
    calendarName: string,
  ): Promise<void> {
    const { meta } = await this.getMeta(tenantId);
    await this.saveMeta(tenantId, {
      ...meta,
      calendarProvider: 'google',
      googleCalendar: {
        ...(meta.googleCalendar ?? {}),
        calendarId,
        calendarName,
      },
    });
    await this.upsertConnection({
      tenantId,
      calendarId,
      calendarName,
      connectedEmail: meta.googleCalendar?.connectedEmail,
    });
  }

  async disconnectGoogle(tenantId: string): Promise<void> {
    const { meta } = await this.getMeta(tenantId);
    await this.saveMeta(tenantId, {
      ...meta,
      calendarProvider: 'internal',
      googleCalendar: {},
    });
    await this.prisma.googleCalendarConnection.updateMany({
      where: { tenantId, professionalId: null },
      data: {
        status: 'DISCONNECTED',
        syncToken: null,
        fullSyncRequired: true,
        watchChannelId: null,
        watchResourceId: null,
        watchTokenHash: null,
        watchExpiresAt: null,
      },
    });
  }

  /** Returns fresh tokens (refreshing if expired) or throws if not connected */
  async getGoogleTokens(tenantId: string): Promise<{
    accessToken: string;
    refreshToken: string;
    calendarId: string;
  }> {
    const { meta } = await this.getMeta(tenantId);
    const gc = meta.googleCalendar;
    if (!gc?.accessToken || !gc?.refreshToken || !gc?.calendarId) {
      throw new CalendarConfigurationError(
        'Google Calendar não configurado para este tenant',
      );
    }
    const refreshed = await this.google.refreshIfNeeded(
      gc.accessToken,
      gc.refreshToken,
      gc.tokenExpiry ?? 0,
    );
    if (refreshed.status === 'refreshed') {
      await this.saveMeta(tenantId, {
        ...meta,
        googleCalendar: {
          ...gc,
          accessToken: refreshed.accessToken,
          tokenExpiry: refreshed.expiry,
        },
      });
      return {
        accessToken: refreshed.accessToken,
        refreshToken: gc.refreshToken,
        calendarId: gc.calendarId,
      };
    }
    if (refreshed.status === 'failed') {
      await this.stampTenantDisconnected(tenantId, meta, gc, refreshed.error);
      throw new CalendarConfigurationError(
        'Google Calendar desconectado — reconecte a conta no painel.',
      );
    }
    return {
      accessToken: gc.accessToken,
      refreshToken: gc.refreshToken,
      calendarId: gc.calendarId,
    };
  }

  /** Save Google tokens for a specific professional (separate Google account per doctor) */
  async saveGoogleTokensForProfessional(
    professionalId: string,
    tokens: {
      accessToken: string;
      refreshToken: string;
      expiry: number;
      email?: string;
    },
  ): Promise<void> {
    const prof = await this.prisma.professional.findUnique({
      where: { id: professionalId },
    });
    if (!prof) throw new NotFoundException('Profissional não encontrado');
    const meta = (prof.metadata ?? {}) as ProfessionalMeta;
    const existing = meta.googleCalendar ?? {};

    // Auto-pick the user's primary calendar if none has been selected yet. Without this,
    // tokens are saved but professionalHasGoogleCalendar() still returns false (silent disconnect)
    // because it requires calendarId — see #243.
    let calendarId = existing.calendarId;
    let calendarName = existing.calendarName;
    if (!calendarId) {
      try {
        const cals = await this.google.listCalendars(
          tokens.accessToken,
          tokens.refreshToken,
        );
        const primary = cals.find((c) => c.primary) ?? cals[0];
        if (primary?.id) {
          calendarId = primary.id;
          calendarName = primary.name;
        }
      } catch (err) {
        this.logger.warn(
          `Could not auto-pick primary calendar for prof ${professionalId}: ${String(err)}`,
        );
      }
    }

    // Strip any disconnectedAt/Reason stamp — the operator just reconnected.
    const rest = { ...existing };
    delete rest.disconnectedAt;
    delete rest.disconnectedReason;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: {
        metadata: JSON.parse(
          JSON.stringify({
            ...meta,
            googleCalendar: {
              ...rest,
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
              tokenExpiry: tokens.expiry,
              connectedAt: new Date().toISOString(),
              connectedEmail: tokens.email ?? existing.connectedEmail ?? '',
              ...(calendarId && { calendarId, calendarName }),
            },
            ...(calendarId && { googleCalendarId: calendarId }),
          }),
        ),
      },
    });
    if (calendarId) {
      await this.upsertConnection({
        tenantId: prof.tenantId,
        professionalId,
        calendarId,
        calendarName,
        connectedEmail: tokens.email ?? existing.connectedEmail,
      });
    }
  }

  async listGoogleCalendarsForProfessional(
    tenantId: string,
    professionalId: string,
  ) {
    const prof = await this.prisma.professional.findFirst({
      where: { id: professionalId, tenantId },
    });
    const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
    const gc = meta.googleCalendar;
    if (!gc?.accessToken || !gc?.refreshToken)
      throw new NotFoundException(
        'Google Calendar não conectado para este profissional',
      );
    return this.google.listCalendars(gc.accessToken, gc.refreshToken);
  }

  async setGoogleCalendarForProfessional(
    tenantId: string,
    professionalId: string,
    calendarId: string,
    calendarName: string,
  ): Promise<void> {
    const prof = await this.prisma.professional.findFirst({
      where: { id: professionalId, tenantId },
    });
    if (!prof) throw new NotFoundException('Profissional não encontrado');
    const meta = (prof.metadata ?? {}) as ProfessionalMeta;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: {
        metadata: JSON.parse(
          JSON.stringify({
            ...meta,
            googleCalendar: {
              ...(meta.googleCalendar ?? {}),
              calendarId,
              calendarName,
            },
            googleCalendarId: calendarId,
          }),
        ),
      },
    });
    await this.upsertConnection({
      tenantId,
      professionalId,
      calendarId,
      calendarName,
      connectedEmail: meta.googleCalendar?.connectedEmail,
    });
  }

  async getProfessionalCalendarStatus(
    tenantId: string,
    professionalId: string,
  ) {
    const prof = await this.prisma.professional.findFirst({
      where: { id: professionalId, tenantId },
    });
    const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
    const gc = meta.googleCalendar ?? {};
    const disconnected = !!gc.disconnectedAt;
    const connection =
      gc.calendarId && gc.accessToken && gc.refreshToken && !gc.disconnectedAt
        ? await this.upsertConnection({
            tenantId,
            professionalId,
            calendarId: gc.calendarId,
            calendarName: gc.calendarName,
            connectedEmail: gc.connectedEmail,
          })
        : null;
    return {
      connected: !!(gc.accessToken && gc.refreshToken) && !disconnected,
      calendarId: gc.calendarId ?? null,
      calendarName: gc.calendarName ?? null,
      connectedEmail: gc.connectedEmail ?? null,
      connectedAt: gc.connectedAt ?? null,
      disconnectedAt: gc.disconnectedAt ?? null,
      disconnectedReason: gc.disconnectedReason ?? null,
      syncStatus: connection?.status ?? null,
      lastSyncedAt: connection?.lastSyncedAt?.toISOString() ?? null,
      watchExpiresAt: connection?.watchExpiresAt?.toISOString() ?? null,
      syncHealthy:
        connection?.status === 'ACTIVE' &&
        !!connection.lastSyncedAt &&
        Date.now() - connection.lastSyncedAt.getTime() < 2 * 60_000,
    };
  }

  async disconnectProfessionalGoogle(
    tenantId: string,
    professionalId: string,
  ): Promise<void> {
    const prof = await this.prisma.professional.findFirst({
      where: { id: professionalId, tenantId },
    });
    if (!prof) throw new NotFoundException('Profissional não encontrado');
    const meta = (prof.metadata ?? {}) as ProfessionalMeta;
    const rest = { ...meta };
    delete rest.googleCalendar;
    delete rest.googleCalendarId;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: { metadata: JSON.parse(JSON.stringify(rest)) },
    });
    await this.prisma.googleCalendarConnection.updateMany({
      where: { tenantId, professionalId },
      data: {
        status: 'DISCONNECTED',
        syncToken: null,
        fullSyncRequired: true,
        watchChannelId: null,
        watchResourceId: null,
        watchTokenHash: null,
        watchExpiresAt: null,
      },
    });
  }

  /**
   * Resolves tokens for an event operation.
   * Priority: professional own tokens → tenant tokens.
   * CalendarId: professional.googleCalendar.calendarId → professional.googleCalendarId → tenant calendarId.
   */
  async getGoogleTokensFor(
    tenantId: string,
    professionalId?: string,
  ): Promise<{
    accessToken: string;
    refreshToken: string;
    calendarId: string;
  }> {
    if (professionalId) {
      const prof = await this.prisma.professional.findFirst({
        where: { id: professionalId, tenantId },
      });
      if (!prof) {
        throw new NotFoundException('Profissional não encontrado');
      }
      const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
      const gc = meta.googleCalendar;
      if (gc?.accessToken && gc?.refreshToken && gc?.calendarId) {
        const refreshed = await this.google.refreshIfNeeded(
          gc.accessToken,
          gc.refreshToken,
          gc.tokenExpiry ?? 0,
        );
        if (refreshed.status === 'refreshed') {
          await this.prisma.professional.update({
            where: { id: professionalId },
            data: {
              metadata: JSON.parse(
                JSON.stringify({
                  ...meta,
                  googleCalendar: {
                    ...gc,
                    accessToken: refreshed.accessToken,
                    tokenExpiry: refreshed.expiry,
                  },
                }),
              ),
            },
          });
          return {
            accessToken: refreshed.accessToken,
            refreshToken: gc.refreshToken,
            calendarId: gc.calendarId,
          };
        }
        if (refreshed.status === 'failed') {
          await this.stampProfessionalDisconnected(
            professionalId,
            meta,
            gc,
            refreshed.error,
          );
          throw new CalendarConfigurationError(
            `Google Calendar do profissional ${professionalId} desconectado — reconecte a conta.`,
          );
        }
        return {
          accessToken: gc.accessToken,
          refreshToken: gc.refreshToken,
          calendarId: gc.calendarId,
        };
      }
    }
    // Fall back to tenant-level tokens
    return this.getGoogleTokens(tenantId);
  }

  /** Stamp disconnectedAt on tenant.metadata.googleCalendar after a permanent refresh failure. */
  private async stampTenantDisconnected(
    tenantId: string,
    meta: TenantMeta,
    gc: GoogleCalendarConfig,
    reason: string,
  ): Promise<void> {
    this.logger.warn(
      `Stamping tenant ${tenantId} GCal as disconnected: ${reason}`,
    );
    await this.saveMeta(tenantId, {
      ...meta,
      googleCalendar: {
        ...gc,
        disconnectedAt: new Date().toISOString(),
        disconnectedReason: 'refresh_failed',
      },
    });
  }

  /** Stamp disconnectedAt on professional.metadata.googleCalendar after a permanent refresh failure. */
  private async stampProfessionalDisconnected(
    professionalId: string,
    meta: ProfessionalMeta,
    gc: GoogleCalendarConfig,
    reason: string,
  ): Promise<void> {
    this.logger.warn(
      `Stamping professional ${professionalId} GCal as disconnected: ${reason}`,
    );
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: {
        metadata: JSON.parse(
          JSON.stringify({
            ...meta,
            googleCalendar: {
              ...gc,
              disconnectedAt: new Date().toISOString(),
              disconnectedReason: 'refresh_failed',
            },
          }),
        ),
      },
    });
  }

  /**
   * True when this professional had a connected Google Calendar that is now
   * stamped as disconnected (refresh failure on previously-valid tokens).
   * Used by the bot to refuse offering/confirming slots with a doctor whose
   * calendar can't be safely consulted.
   */
  async isProfessionalCalendarDisconnected(
    professionalId: string,
  ): Promise<boolean> {
    const prof = await this.prisma.professional.findUnique({
      where: { id: professionalId },
    });
    const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
    const gc = meta.googleCalendar;
    return !!(gc?.accessToken && gc?.disconnectedAt);
  }

  /** Set a per-doctor Google Calendar ID (when sharing tenant account) */
  async setProfessionalCalendar(
    professionalId: string,
    googleCalendarId: string,
  ): Promise<void> {
    const prof = await this.prisma.professional.findUnique({
      where: { id: professionalId },
    });
    if (!prof) throw new NotFoundException('Profissional não encontrado');
    const meta = (prof.metadata ?? {}) as Record<string, unknown>;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: {
        metadata: JSON.parse(JSON.stringify({ ...meta, googleCalendarId })),
      },
    });
  }

  async getProvider(tenantId: string): Promise<CalendarProvider> {
    const { meta } = await this.getMeta(tenantId);
    return meta.calendarProvider ?? 'internal';
  }

  async getConnectionFor(tenantId: string, professionalId?: string) {
    if (professionalId) {
      const professional = await this.prisma.professional.findFirst({
        where: { id: professionalId, tenantId },
        select: { metadata: true },
      });
      if (!professional)
        throw new NotFoundException('Profissional não encontrado');
      const meta = (professional.metadata ?? {}) as ProfessionalMeta;
      const gc = meta.googleCalendar;
      if (
        gc?.accessToken &&
        gc.refreshToken &&
        gc.calendarId &&
        !gc.disconnectedAt
      ) {
        return this.upsertConnection({
          tenantId,
          professionalId,
          calendarId: gc.calendarId,
          calendarName: gc.calendarName,
          connectedEmail: gc.connectedEmail,
        });
      }
    }

    const { meta } = await this.getMeta(tenantId);
    const gc = meta.googleCalendar;
    if (
      meta.calendarProvider === 'google' &&
      gc?.accessToken &&
      gc.refreshToken &&
      gc.calendarId &&
      !gc.disconnectedAt
    ) {
      return this.upsertConnection({
        tenantId,
        calendarId: gc.calendarId,
        calendarName: gc.calendarName,
        connectedEmail: gc.connectedEmail,
      });
    }
    throw new CalendarConfigurationError(
      'Google Calendar não configurado para esta agenda',
    );
  }

  async requestConnectionSync(connectionId: string): Promise<void> {
    await this.prisma.googleCalendarConnection.update({
      where: { id: connectionId },
      data: { syncRequestedAt: new Date() },
    });
  }

  async discoverConfiguredConnections(): Promise<number> {
    let discovered = 0;
    const tenants = await this.prisma.tenant.findMany({
      select: { id: true, metadata: true },
    });
    for (const tenant of tenants) {
      const meta = (tenant.metadata ?? {}) as TenantMeta;
      const gc = meta.googleCalendar;
      if (
        meta.calendarProvider === 'google' &&
        gc?.accessToken &&
        gc.refreshToken &&
        gc.calendarId &&
        !gc.disconnectedAt
      ) {
        await this.upsertConnection({
          tenantId: tenant.id,
          calendarId: gc.calendarId,
          calendarName: gc.calendarName,
          connectedEmail: gc.connectedEmail,
        });
        discovered += 1;
      }
    }
    const professionals = await this.prisma.professional.findMany({
      select: { id: true, tenantId: true, metadata: true },
    });
    for (const professional of professionals) {
      const meta = (professional.metadata ?? {}) as ProfessionalMeta;
      const gc = meta.googleCalendar;
      if (
        gc?.accessToken &&
        gc.refreshToken &&
        gc.calendarId &&
        !gc.disconnectedAt
      ) {
        await this.upsertConnection({
          tenantId: professional.tenantId,
          professionalId: professional.id,
          calendarId: gc.calendarId,
          calendarName: gc.calendarName,
          connectedEmail: gc.connectedEmail,
        });
        discovered += 1;
      }
    }
    return discovered;
  }

  private async upsertConnection(input: {
    tenantId: string;
    professionalId?: string;
    calendarId: string;
    calendarName?: string;
    connectedEmail?: string;
  }) {
    const ownerWhere = {
      tenantId: input.tenantId,
      professionalId: input.professionalId ?? null,
      status: { not: 'DISCONNECTED' as const },
    };
    const existing = await this.prisma.googleCalendarConnection.findFirst({
      where: ownerWhere,
    });
    if (existing?.calendarId === input.calendarId) {
      return this.prisma.googleCalendarConnection.update({
        where: { id: existing.id },
        data: {
          calendarName: input.calendarName ?? existing.calendarName,
          connectedEmail: input.connectedEmail ?? existing.connectedEmail,
          ...(existing.status === 'REQUIRES_RECONNECT'
            ? {
                status: 'REQUIRES_FULL_SYNC',
                fullSyncRequired: true,
                syncRequestedAt: new Date(),
              }
            : {}),
        },
      });
    }
    return this.prisma.$transaction(async (tx) => {
      if (existing) {
        await tx.googleCalendarConnection.update({
          where: { id: existing.id },
          data: {
            status: 'DISCONNECTED',
            syncToken: null,
            watchChannelId: null,
            watchResourceId: null,
            watchTokenHash: null,
            watchExpiresAt: null,
          },
        });
      }
      return tx.googleCalendarConnection.create({
        data: {
          tenantId: input.tenantId,
          professionalId: input.professionalId ?? null,
          calendarId: input.calendarId,
          calendarName: input.calendarName,
          connectedEmail: input.connectedEmail,
          status: 'REQUIRES_FULL_SYNC',
          fullSyncRequired: true,
          syncRequestedAt: new Date(),
        },
      });
    });
  }

  async professionalHasGoogleCalendar(
    professionalId: string,
    tenantId?: string,
  ): Promise<boolean> {
    const prof = tenantId
      ? await this.prisma.professional.findFirst({
          where: { id: professionalId, tenantId },
        })
      : await this.prisma.professional.findUnique({
          where: { id: professionalId },
        });
    const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
    const gc = meta.googleCalendar;
    // A disconnected calendar still has tokens in metadata (so the operator can see
    // it needs reconnecting in the UI), but it is NOT usable for booking — caller
    // should NOT mirror writes nor query slots. Return false so shouldMirrorToGoogle
    // and getAvailableSlotsFor both short-circuit to DB-only paths.
    if (gc?.disconnectedAt) return false;
    return !!(gc?.accessToken && gc?.refreshToken && gc?.calendarId);
  }

  async getAvailableSlots(
    tenantId: string,
    date: string,
    durationMins = 30,
  ): Promise<string[]> {
    if (await this.shouldMirrorToGoogle(tenantId)) {
      try {
        const { accessToken, refreshToken, calendarId } =
          await this.getGoogleTokens(tenantId);
        return await this.google.getAvailableSlots(
          accessToken,
          refreshToken,
          calendarId,
          date,
          durationMins,
        );
      } catch (err) {
        const status = providerStatus(err);
        const summary = safeErrorSummary(err);
        this.logger.warn(
          `Google Calendar availability failed closed (${summary})`,
        );
        throw new GoogleCalendarSyncError(
          'read',
          `Google Calendar availability failed (${summary})`,
          status,
          providerRetryable(err, status),
        );
      }
    }
    return []; // internal handled by EventsService directly
  }

  /** True when SOME Google Calendar is configured (tenant or per-doctor) and the
   *  caller is expected to mirror writes. */
  async shouldMirrorToGoogle(
    tenantId: string,
    professionalId?: string,
  ): Promise<boolean> {
    if (professionalId) {
      const professional = await this.prisma.professional.findFirst({
        where: { id: professionalId, tenantId },
        select: { metadata: true },
      });
      if (!professional)
        throw new NotFoundException('Profissional não encontrado');
      const professionalMeta = (professional.metadata ??
        {}) as ProfessionalMeta;
      const professionalCalendar = professionalMeta.googleCalendar;
      if (
        professionalCalendar?.disconnectedAt &&
        (professionalCalendar.accessToken ||
          professionalCalendar.refreshToken ||
          professionalCalendar.calendarId)
      ) {
        throw calendarUnavailable('PROFESSIONAL_GOOGLE_CALENDAR_DISCONNECTED');
      }
      if (
        professionalCalendar?.accessToken &&
        professionalCalendar.refreshToken &&
        professionalCalendar.calendarId
      ) {
        return true;
      }
    }

    const { meta } = await this.getMeta(tenantId);
    if (meta.calendarProvider !== 'google') return false;
    const tenantCalendar = meta.googleCalendar;
    if (
      tenantCalendar?.disconnectedAt ||
      !tenantCalendar?.accessToken ||
      !tenantCalendar.refreshToken ||
      !tenantCalendar.calendarId
    ) {
      throw calendarUnavailable('TENANT_GOOGLE_CALENDAR_UNAVAILABLE');
    }
    return true;
  }

  async createGoogleEvent(
    tenantId: string,
    event: {
      title: string;
      startsAt: string;
      durationMins?: number;
      contactName?: string;
      externalId?: string;
      platformEventId?: string;
    },
    professionalId?: string,
  ): Promise<{ googleEventId: string; htmlLink: string }> {
    try {
      const { accessToken, refreshToken, calendarId } =
        await this.getGoogleTokensFor(tenantId, professionalId);
      return await this.google.createEvent(
        accessToken,
        refreshToken,
        calendarId,
        event,
      );
    } catch (err) {
      const status = providerStatus(err);
      const summary = safeErrorSummary(err);
      this.logger.error(`Google Calendar create failed (${summary})`);
      throw new GoogleCalendarSyncError(
        'create',
        `Google Calendar create failed (${summary})`,
        status,
        providerRetryable(err, status),
      );
    }
  }

  async updateGoogleEvent(
    tenantId: string,
    googleEventId: string,
    patch: { title?: string; startsAt?: string; durationMins?: number },
    professionalId?: string,
  ): Promise<void> {
    try {
      const { accessToken, refreshToken, calendarId } =
        await this.getGoogleTokensFor(tenantId, professionalId);
      await this.google.updateEvent(
        accessToken,
        refreshToken,
        calendarId,
        googleEventId,
        patch,
      );
    } catch (err) {
      const status = providerStatus(err);
      const summary = safeErrorSummary(err);
      this.logger.error(`Google Calendar update failed (${summary})`);
      throw new GoogleCalendarSyncError(
        'update',
        `Google Calendar update failed (${summary})`,
        status,
        providerRetryable(err, status),
      );
    }
  }

  async deleteGoogleEvent(
    tenantId: string,
    googleEventId: string,
    professionalId?: string,
  ): Promise<void> {
    try {
      const { accessToken, refreshToken, calendarId } =
        await this.getGoogleTokensFor(tenantId, professionalId);
      await this.google.deleteEvent(
        accessToken,
        refreshToken,
        calendarId,
        googleEventId,
      );
    } catch (err) {
      const status = providerStatus(err);
      const summary = safeErrorSummary(err);
      this.logger.error(`Google Calendar delete failed (${summary})`);
      throw new GoogleCalendarSyncError(
        'delete',
        `Google Calendar delete failed (${summary})`,
        status,
        providerRetryable(err, status),
      );
    }
  }

  /**
   * Returns the GCal-side state of an event (or null when GCal no longer has it —
   * deleted in the UI or marked cancelled). Used by reconciliation; intentionally
   * does NOT throw GoogleCalendarSyncError on 404 because that IS the answer here.
   */
  async getGoogleEvent(
    tenantId: string,
    googleEventId: string,
    professionalId?: string,
  ): Promise<{
    startsAt: string;
    endsAt: string;
    status: string;
    platformEventId?: string;
  } | null> {
    const { accessToken, refreshToken, calendarId } =
      await this.getGoogleTokensFor(tenantId, professionalId);
    return this.google.getEvent(
      accessToken,
      refreshToken,
      calendarId,
      googleEventId,
    );
  }

  async getBusyIntervalsFor(
    tenantId: string,
    timeMin: string,
    timeMax: string,
    professionalId?: string,
  ): Promise<GoogleBusyInterval[]> {
    try {
      const { accessToken, refreshToken, calendarId } =
        await this.getGoogleTokensFor(tenantId, professionalId);
      return await this.google.getBusyIntervals(
        accessToken,
        refreshToken,
        calendarId,
        timeMin,
        timeMax,
      );
    } catch (err) {
      const status = providerStatus(err);
      const summary = safeErrorSummary(err);
      throw new GoogleCalendarSyncError(
        'read',
        `Google Calendar busy query failed (${summary})`,
        status,
        providerRetryable(err, status),
      );
    }
  }

  async getAvailableSlotsFor(
    tenantId: string,
    date: string,
    durationMins = 30,
    professionalId?: string,
  ): Promise<string[]> {
    if (await this.shouldMirrorToGoogle(tenantId, professionalId)) {
      try {
        const { accessToken, refreshToken, calendarId } =
          await this.getGoogleTokensFor(tenantId, professionalId);
        return await this.google.getAvailableSlots(
          accessToken,
          refreshToken,
          calendarId,
          date,
          durationMins,
        );
      } catch (err) {
        const status = providerStatus(err);
        const summary = safeErrorSummary(err);
        this.logger.warn(`Google Calendar slots failed closed (${summary})`);
        throw new GoogleCalendarSyncError(
          'read',
          `Google Calendar availability failed (${summary})`,
          status,
          providerRetryable(err, status),
        );
      }
    }
    return [];
  }
}

function calendarUnavailable(code: string): ServiceUnavailableException {
  return new ServiceUnavailableException({
    code,
    message:
      'A agenda do Google está desconectada ou incompleta. Reconecte-a antes de consultar ou alterar horários.',
  });
}

function providerStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = error as {
    statusCode?: unknown;
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown };
    getStatus?: () => unknown;
  };
  if (typeof value.statusCode === 'number') return value.statusCode;
  if (typeof value.status === 'number') return value.status;
  if (typeof value.code === 'number') return value.code;
  if (typeof value.response?.status === 'number') return value.response.status;
  if (typeof value.getStatus === 'function') {
    const status = value.getStatus();
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function providerRetryable(
  error: unknown,
  status: number | undefined,
): boolean {
  if (
    error &&
    typeof error === 'object' &&
    typeof (error as { retryable?: unknown }).retryable === 'boolean'
  ) {
    return (error as { retryable: boolean }).retryable;
  }
  return (
    status === undefined || status === 408 || status === 429 || status >= 500
  );
}
