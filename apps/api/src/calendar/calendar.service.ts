import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { GoogleCalendarService } from './google-calendar.service';
import { CalendarProvider, GoogleCalendarConfig } from './calendar.types';

/** Thrown when a Google Calendar mirror operation fails so the caller can decide
 *  whether to roll back the DB row (creates) or merely flag a sync error
 *  (updates/cancels). Replaces the previous logger.warn + return null pattern
 *  which let the bot confirm appointments that never reached Google Calendar. */
export class GoogleCalendarSyncError extends Error {
  constructor(public readonly op: 'create' | 'update' | 'delete', message: string) {
    super(message);
    this.name = 'GoogleCalendarSyncError';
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

  private async getMeta(tenantId: string): Promise<{ tenant: { id: string }; meta: TenantMeta }> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Tenant não encontrado');
    return { tenant, meta: (tenant.metadata ?? {}) as TenantMeta };
  }

  private async saveMeta(tenantId: string, meta: TenantMeta): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.tenant.update({ where: { id: tenantId }, data: { metadata: JSON.parse(JSON.stringify(meta)) } });
  }

  async getStatus(tenantId: string) {
    const { meta } = await this.getMeta(tenantId);
    const gc = meta.googleCalendar ?? {};
    return {
      provider: meta.calendarProvider ?? 'internal',
      google: {
        connected: !!(gc.accessToken && gc.refreshToken),
        calendarId: gc.calendarId ?? null,
        calendarName: gc.calendarName ?? null,
        connectedAt: gc.connectedAt ?? null,
        connectedEmail: gc.connectedEmail ?? null,
      },
    };
  }

  async setProvider(tenantId: string, provider: CalendarProvider): Promise<void> {
    const { meta } = await this.getMeta(tenantId);
    await this.saveMeta(tenantId, { ...meta, calendarProvider: provider });
  }

  async saveGoogleTokens(
    tenantId: string,
    tokens: { accessToken: string; refreshToken: string; expiry: number },
  ): Promise<void> {
    const { meta } = await this.getMeta(tenantId);
    const existing = meta.googleCalendar ?? {};
    // Strip any disconnectedAt/Reason stamp — the operator just reconnected.
    const { disconnectedAt: _da, disconnectedReason: _dr, ...rest } = existing;
    await this.saveMeta(tenantId, {
      ...meta,
      googleCalendar: {
        ...rest,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenExpiry: tokens.expiry,
        connectedAt: new Date().toISOString(),
      },
    });
  }

  async listGoogleCalendars(tenantId: string) {
    const { meta } = await this.getMeta(tenantId);
    const gc = meta.googleCalendar;
    if (!gc?.accessToken || !gc?.refreshToken) throw new NotFoundException('Google Calendar não conectado');
    const refreshed = await this.google.refreshIfNeeded(gc.accessToken, gc.refreshToken, gc.tokenExpiry ?? 0);
    if (refreshed.status === 'refreshed') {
      await this.saveMeta(tenantId, {
        ...meta,
        googleCalendar: { ...gc, accessToken: refreshed.accessToken, tokenExpiry: refreshed.expiry },
      });
      gc.accessToken = refreshed.accessToken;
    } else if (refreshed.status === 'failed') {
      await this.stampTenantDisconnected(tenantId, meta, gc, refreshed.error);
      throw new NotFoundException('Google Calendar desconectado — reconecte a conta.');
    }
    return this.google.listCalendars(gc.accessToken, gc.refreshToken);
  }

  async setGoogleCalendar(tenantId: string, calendarId: string, calendarName: string): Promise<void> {
    const { meta } = await this.getMeta(tenantId);
    await this.saveMeta(tenantId, {
      ...meta,
      calendarProvider: 'google',
      googleCalendar: { ...(meta.googleCalendar ?? {}), calendarId, calendarName },
    });
  }

  async disconnectGoogle(tenantId: string): Promise<void> {
    const { meta } = await this.getMeta(tenantId);
    await this.saveMeta(tenantId, { ...meta, calendarProvider: 'internal', googleCalendar: {} });
  }

  /** Returns fresh tokens (refreshing if expired) or throws if not connected */
  async getGoogleTokens(tenantId: string): Promise<{ accessToken: string; refreshToken: string; calendarId: string }> {
    const { meta } = await this.getMeta(tenantId);
    const gc = meta.googleCalendar;
    if (!gc?.accessToken || !gc?.refreshToken || !gc?.calendarId) {
      throw new Error('Google Calendar não configurado para este tenant');
    }
    const refreshed = await this.google.refreshIfNeeded(gc.accessToken, gc.refreshToken, gc.tokenExpiry ?? 0);
    if (refreshed.status === 'refreshed') {
      await this.saveMeta(tenantId, {
        ...meta,
        googleCalendar: { ...gc, accessToken: refreshed.accessToken, tokenExpiry: refreshed.expiry },
      });
      return { accessToken: refreshed.accessToken, refreshToken: gc.refreshToken, calendarId: gc.calendarId };
    }
    if (refreshed.status === 'failed') {
      await this.stampTenantDisconnected(tenantId, meta, gc, refreshed.error);
      throw new Error('Google Calendar desconectado — reconecte a conta no painel.');
    }
    return { accessToken: gc.accessToken, refreshToken: gc.refreshToken, calendarId: gc.calendarId };
  }

  /** Save Google tokens for a specific professional (separate Google account per doctor) */
  async saveGoogleTokensForProfessional(
    professionalId: string,
    tokens: { accessToken: string; refreshToken: string; expiry: number; email?: string },
  ): Promise<void> {
    const prof = await this.prisma.professional.findUnique({ where: { id: professionalId } });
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
        const cals = await this.google.listCalendars(tokens.accessToken, tokens.refreshToken);
        const primary = cals.find((c) => c.primary) ?? cals[0];
        if (primary?.id) {
          calendarId = primary.id;
          calendarName = primary.name;
        }
      } catch (err) {
        this.logger.warn(`Could not auto-pick primary calendar for prof ${professionalId}: ${String(err)}`);
      }
    }

    // Strip any disconnectedAt/Reason stamp — the operator just reconnected.
    const { disconnectedAt: _da, disconnectedReason: _dr, ...rest } = existing;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: {
        metadata: JSON.parse(JSON.stringify({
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
        })),
      },
    });
  }

  async listGoogleCalendarsForProfessional(professionalId: string) {
    const prof = await this.prisma.professional.findUnique({ where: { id: professionalId } });
    const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
    const gc = meta.googleCalendar;
    if (!gc?.accessToken || !gc?.refreshToken) throw new NotFoundException('Google Calendar não conectado para este profissional');
    return this.google.listCalendars(gc.accessToken, gc.refreshToken);
  }

  async setGoogleCalendarForProfessional(professionalId: string, calendarId: string, calendarName: string): Promise<void> {
    const prof = await this.prisma.professional.findUnique({ where: { id: professionalId } });
    if (!prof) throw new NotFoundException('Profissional não encontrado');
    const meta = (prof.metadata ?? {}) as ProfessionalMeta;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: {
        metadata: JSON.parse(JSON.stringify({
          ...meta,
          googleCalendar: { ...(meta.googleCalendar ?? {}), calendarId, calendarName },
          googleCalendarId: calendarId,
        })),
      },
    });
  }

  async getProfessionalCalendarStatus(professionalId: string) {
    const prof = await this.prisma.professional.findUnique({ where: { id: professionalId } });
    const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
    const gc = meta.googleCalendar ?? {};
    const disconnected = !!gc.disconnectedAt;
    return {
      connected: !!(gc.accessToken && gc.refreshToken) && !disconnected,
      calendarId: gc.calendarId ?? null,
      calendarName: gc.calendarName ?? null,
      connectedEmail: gc.connectedEmail ?? null,
      connectedAt: gc.connectedAt ?? null,
      disconnectedAt: gc.disconnectedAt ?? null,
      disconnectedReason: gc.disconnectedReason ?? null,
    };
  }

  async disconnectProfessionalGoogle(professionalId: string): Promise<void> {
    const prof = await this.prisma.professional.findUnique({ where: { id: professionalId } });
    if (!prof) throw new NotFoundException('Profissional não encontrado');
    const meta = (prof.metadata ?? {}) as ProfessionalMeta;
    const { googleCalendar: _gc, googleCalendarId: _gci, ...rest } = meta;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: { metadata: JSON.parse(JSON.stringify(rest)) },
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
  ): Promise<{ accessToken: string; refreshToken: string; calendarId: string }> {
    if (professionalId) {
      const prof = await this.prisma.professional.findUnique({ where: { id: professionalId } });
      const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
      const gc = meta.googleCalendar;
      if (gc?.accessToken && gc?.refreshToken && gc?.calendarId) {
        const refreshed = await this.google.refreshIfNeeded(gc.accessToken, gc.refreshToken, gc.tokenExpiry ?? 0);
        if (refreshed.status === 'refreshed') {
          await this.prisma.professional.update({
            where: { id: professionalId },
            data: { metadata: JSON.parse(JSON.stringify({ ...meta, googleCalendar: { ...gc, accessToken: refreshed.accessToken, tokenExpiry: refreshed.expiry } })) },
          });
          return { accessToken: refreshed.accessToken, refreshToken: gc.refreshToken, calendarId: gc.calendarId };
        }
        if (refreshed.status === 'failed') {
          await this.stampProfessionalDisconnected(professionalId, meta, gc, refreshed.error);
          throw new Error(`Google Calendar do profissional ${professionalId} desconectado — reconecte a conta.`);
        }
        return { accessToken: gc.accessToken, refreshToken: gc.refreshToken, calendarId: gc.calendarId };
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
    this.logger.warn(`Stamping tenant ${tenantId} GCal as disconnected: ${reason}`);
    await this.saveMeta(tenantId, {
      ...meta,
      googleCalendar: { ...gc, disconnectedAt: new Date().toISOString(), disconnectedReason: 'refresh_failed' },
    });
  }

  /** Stamp disconnectedAt on professional.metadata.googleCalendar after a permanent refresh failure. */
  private async stampProfessionalDisconnected(
    professionalId: string,
    meta: ProfessionalMeta,
    gc: GoogleCalendarConfig,
    reason: string,
  ): Promise<void> {
    this.logger.warn(`Stamping professional ${professionalId} GCal as disconnected: ${reason}`);
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: {
        metadata: JSON.parse(JSON.stringify({
          ...meta,
          googleCalendar: { ...gc, disconnectedAt: new Date().toISOString(), disconnectedReason: 'refresh_failed' },
        })),
      },
    });
  }

  /**
   * True when this professional had a connected Google Calendar that is now
   * stamped as disconnected (refresh failure on previously-valid tokens).
   * Used by the bot to refuse offering/confirming slots with a doctor whose
   * calendar can't be safely consulted.
   */
  async isProfessionalCalendarDisconnected(professionalId: string): Promise<boolean> {
    const prof = await this.prisma.professional.findUnique({ where: { id: professionalId } });
    const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
    const gc = meta.googleCalendar;
    return !!(gc?.accessToken && gc?.disconnectedAt);
  }

  /** Set a per-doctor Google Calendar ID (when sharing tenant account) */
  async setProfessionalCalendar(professionalId: string, googleCalendarId: string): Promise<void> {
    const prof = await this.prisma.professional.findUnique({ where: { id: professionalId } });
    if (!prof) throw new NotFoundException('Profissional não encontrado');
    const meta = (prof.metadata ?? {}) as Record<string, unknown>;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    await this.prisma.professional.update({
      where: { id: professionalId },
      data: { metadata: JSON.parse(JSON.stringify({ ...meta, googleCalendarId })) },
    });
  }

  async getProvider(tenantId: string): Promise<CalendarProvider> {
    const { meta } = await this.getMeta(tenantId);
    return meta.calendarProvider ?? 'internal';
  }

  async professionalHasGoogleCalendar(professionalId: string): Promise<boolean> {
    const prof = await this.prisma.professional.findUnique({ where: { id: professionalId } });
    const meta = (prof?.metadata ?? {}) as ProfessionalMeta;
    const gc = meta.googleCalendar;
    // A disconnected calendar still has tokens in metadata (so the operator can see
    // it needs reconnecting in the UI), but it is NOT usable for booking — caller
    // should NOT mirror writes nor query slots. Return false so shouldMirrorToGoogle
    // and getAvailableSlotsFor both short-circuit to DB-only paths.
    if (gc?.disconnectedAt) return false;
    return !!(gc?.accessToken && gc?.refreshToken && gc?.calendarId);
  }

  async getAvailableSlots(tenantId: string, date: string, durationMins = 30): Promise<string[]> {
    const provider = await this.getProvider(tenantId);
    if (provider === 'google') {
      try {
        const { accessToken, refreshToken, calendarId } = await this.getGoogleTokens(tenantId);
        return await this.google.getAvailableSlots(accessToken, refreshToken, calendarId, date, durationMins);
      } catch (err) {
        this.logger.warn(`Google Calendar slots failed, falling back to internal: ${String(err)}`);
      }
    }
    return []; // internal handled by EventsService directly
  }

  /** True when SOME Google Calendar is configured (tenant or per-doctor) and the
   *  caller is expected to mirror writes. */
  async shouldMirrorToGoogle(tenantId: string, professionalId?: string): Promise<boolean> {
    if (professionalId && (await this.professionalHasGoogleCalendar(professionalId))) {
      return true;
    }
    return (await this.getProvider(tenantId)) === 'google';
  }

  async createGoogleEvent(
    tenantId: string,
    event: { title: string; startsAt: string; durationMins?: number; contactName?: string },
    professionalId?: string,
  ): Promise<{ googleEventId: string; htmlLink: string }> {
    try {
      const { accessToken, refreshToken, calendarId } = await this.getGoogleTokensFor(tenantId, professionalId);
      return await this.google.createEvent(accessToken, refreshToken, calendarId, event);
    } catch (err) {
      this.logger.error(`Google Calendar create failed: ${String(err)}`);
      throw new GoogleCalendarSyncError('create', String(err));
    }
  }

  async updateGoogleEvent(
    tenantId: string,
    googleEventId: string,
    patch: { title?: string; startsAt?: string },
    professionalId?: string,
  ): Promise<void> {
    try {
      const { accessToken, refreshToken, calendarId } = await this.getGoogleTokensFor(tenantId, professionalId);
      await this.google.updateEvent(accessToken, refreshToken, calendarId, googleEventId, patch);
    } catch (err) {
      this.logger.error(`Google Calendar update failed: ${String(err)}`);
      throw new GoogleCalendarSyncError('update', String(err));
    }
  }

  async deleteGoogleEvent(tenantId: string, googleEventId: string, professionalId?: string): Promise<void> {
    try {
      const { accessToken, refreshToken, calendarId } = await this.getGoogleTokensFor(tenantId, professionalId);
      await this.google.deleteEvent(accessToken, refreshToken, calendarId, googleEventId);
    } catch (err) {
      this.logger.error(`Google Calendar delete failed: ${String(err)}`);
      throw new GoogleCalendarSyncError('delete', String(err));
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
  ): Promise<{ startsAt: string; status: string } | null> {
    const { accessToken, refreshToken, calendarId } = await this.getGoogleTokensFor(tenantId, professionalId);
    return this.google.getEvent(accessToken, refreshToken, calendarId, googleEventId);
  }

  async getAvailableSlotsFor(tenantId: string, date: string, durationMins = 30, professionalId?: string): Promise<string[]> {
    const provider = await this.getProvider(tenantId);
    const profHasGoogle = professionalId ? await this.professionalHasGoogleCalendar(professionalId) : false;
    if (provider === 'google' || profHasGoogle) {
      try {
        const { accessToken, refreshToken, calendarId } = await this.getGoogleTokensFor(tenantId, professionalId);
        return await this.google.getAvailableSlots(accessToken, refreshToken, calendarId, date, durationMins);
      } catch (err) {
        this.logger.warn(`Google Calendar slots failed, falling back to internal: ${String(err)}`);
      }
    }
    return [];
  }
}
