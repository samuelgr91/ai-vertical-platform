import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CalendarService } from '../calendar/calendar.service';
import { safeErrorSummary } from '../common/security/safe-error';
import {
  CalendarConflictStatus,
  CalendarConflictType,
  CalendarSyncStatus,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarConflictService } from './calendar-conflict.service';

interface ReconciliationCandidate {
  id: string;
  tenantId: string;
  professionalId: string | null;
  startsAt: Date;
  endsAt: Date | null;
  calendarEventId: string | null;
  calendarSyncVersion: number;
  version: number;
}

@Injectable()
export class CalendarReconciliationService {
  private readonly logger = new Logger(CalendarReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly calendar: CalendarService,
    private readonly conflicts: CalendarConflictService,
    private readonly config: ConfigService,
  ) {}

  async reconcileBatch(): Promise<number> {
    const limit = this.positiveConfig('CALENDAR_RECONCILIATION_BATCH_SIZE', 25);
    const staleMs = this.positiveConfig(
      'CALENDAR_RECONCILIATION_STALE_MS',
      15 * 60_000,
    );
    const cutoff = new Date(Date.now() - staleMs);
    const events = await this.prisma.event.findMany({
      where: {
        status: 'scheduled',
        calendarEventId: { not: null },
        calendarSyncStatus: CalendarSyncStatus.SYNCED,
        OR: [
          { calendarLastCheckedAt: null },
          { calendarLastCheckedAt: { lt: cutoff } },
        ],
      },
      select: candidateSelect,
      orderBy: [{ calendarLastCheckedAt: 'asc' }, { createdAt: 'asc' }],
      take: limit,
    });
    await Promise.all(events.map((event) => this.reconcileCandidate(event)));
    return events.length;
  }

  async reconcileTenantEvents(
    tenantId: string,
    eventIds?: string[],
  ): Promise<void> {
    if (eventIds && eventIds.length === 0) return;
    const events = await this.prisma.event.findMany({
      where: {
        tenantId,
        ...(eventIds ? { id: { in: eventIds } } : {}),
        status: 'scheduled',
        calendarEventId: { not: null },
        calendarSyncStatus: CalendarSyncStatus.SYNCED,
      },
      select: candidateSelect,
    });
    await Promise.all(events.map((event) => this.reconcileCandidate(event)));
  }

  private async reconcileCandidate(
    event: ReconciliationCandidate,
  ): Promise<void> {
    if (!event.calendarEventId) return;
    try {
      const remote = await this.calendar.getGoogleEvent(
        event.tenantId,
        event.calendarEventId,
        event.professionalId ?? undefined,
      );
      if (!remote) {
        await this.recordOpenConflict(
          event,
          CalendarConflictType.REMOTE_MISSING,
          null,
        );
        return;
      }
      if (remote.status !== 'confirmed') {
        await this.recordOpenConflict(
          event,
          CalendarConflictType.REMOTE_STATUS_MISMATCH,
          new Date(remote.startsAt),
        );
        return;
      }

      const remoteStartsAt = new Date(remote.startsAt);
      if (Number.isNaN(remoteStartsAt.getTime())) {
        await this.recordOpenConflict(
          event,
          CalendarConflictType.REMOTE_STATUS_MISMATCH,
          null,
        );
        return;
      }
      if (remoteStartsAt.getTime() === event.startsAt.getTime()) {
        await this.markChecked(event);
        return;
      }
      await this.acceptRemoteMoveOrConflict(event, remoteStartsAt);
    } catch (error) {
      // Transient provider failures remain pending for the next periodic pass.
      // No local slot is released and no stale remote state is asserted.
      this.logger.warn(
        `Calendar reconciliation deferred for event ${event.id} (${safeErrorSummary(error)})`,
      );
    }
  }

  private async markChecked(event: ReconciliationCandidate): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.event.updateMany({
        where: {
          id: event.id,
          tenantId: event.tenantId,
          status: 'scheduled',
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarSyncVersion: event.calendarSyncVersion,
        },
        data: { calendarLastCheckedAt: now },
      });
      if (updated.count === 1) {
        await this.conflicts.resolveOpen(event.tenantId, event.id, tx);
      }
    });
  }

  private async recordOpenConflict(
    event: ReconciliationCandidate,
    type: CalendarConflictType,
    remoteStartsAt: Date | null,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.event.updateMany({
        where: {
          id: event.id,
          tenantId: event.tenantId,
          status: 'scheduled',
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarSyncVersion: event.calendarSyncVersion,
        },
        data: {
          calendarSyncStatus: CalendarSyncStatus.CONFLICT,
          calendarLastCheckedAt: now,
        },
      });
      if (updated.count !== 1) return;
      await this.conflicts.record(
        {
          tenantId: event.tenantId,
          eventId: event.id,
          type,
          localStartsAt: event.startsAt,
          remoteStartsAt,
        },
        tx,
      );
    });
  }

  private async acceptRemoteMoveOrConflict(
    event: ReconciliationCandidate,
    remoteStartsAt: Date,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.event.findFirst({
        where: {
          id: event.id,
          tenantId: event.tenantId,
          status: 'scheduled',
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarSyncVersion: event.calendarSyncVersion,
        },
        select: {
          id: true,
          startsAt: true,
          endsAt: true,
          professionalId: true,
          calendarSyncVersion: true,
          version: true,
        },
      });
      if (!current) return;

      const competing = await tx.event.findFirst({
        where: {
          tenantId: event.tenantId,
          professionalId: current.professionalId,
          startsAt: remoteStartsAt,
          status: { notIn: ['cancelled'] },
          NOT: { id: current.id },
        },
        select: { id: true },
      });
      if (competing) {
        const updated = await tx.event.updateMany({
          where: {
            id: current.id,
            tenantId: event.tenantId,
            status: 'scheduled',
            calendarSyncStatus: CalendarSyncStatus.SYNCED,
            calendarSyncVersion: current.calendarSyncVersion,
            startsAt: current.startsAt,
          },
          data: {
            calendarSyncStatus: CalendarSyncStatus.CONFLICT,
            calendarLastCheckedAt: new Date(),
          },
        });
        if (updated.count !== 1) return;
        await this.conflicts.record(
          {
            tenantId: event.tenantId,
            eventId: event.id,
            type: CalendarConflictType.SLOT_COLLISION,
            localStartsAt: current.startsAt,
            remoteStartsAt,
            competingEventId: competing.id,
          },
          tx,
        );
        return;
      }

      const nextVersion = current.calendarSyncVersion + 1;
      const now = new Date();
      const durationMs = current.endsAt
        ? Math.max(0, current.endsAt.getTime() - current.startsAt.getTime())
        : 0;
      const updated = await tx.event.updateMany({
        where: {
          id: current.id,
          tenantId: event.tenantId,
          status: 'scheduled',
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarSyncVersion: current.calendarSyncVersion,
          startsAt: current.startsAt,
          version: current.version,
        },
        data: {
          startsAt: remoteStartsAt,
          ...(current.endsAt
            ? { endsAt: new Date(remoteStartsAt.getTime() + durationMs) }
            : {}),
          calendarSyncVersion: nextVersion,
          calendarSyncedVersion: nextVersion,
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarLastCheckedAt: now,
          calendarLastSyncedAt: now,
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) return;
      await this.conflicts.record(
        {
          tenantId: event.tenantId,
          eventId: event.id,
          type: CalendarConflictType.REMOTE_TIME_CHANGED,
          localStartsAt: current.startsAt,
          remoteStartsAt,
          resolution: 'accepted_remote_change',
        },
        tx,
      );
      await tx.calendarSyncConflict.updateMany({
        where: {
          tenantId: event.tenantId,
          eventId: event.id,
          status: CalendarConflictStatus.OPEN,
        },
        data: {
          status: CalendarConflictStatus.RESOLVED,
          resolvedAt: now,
        },
      });
    });
  }

  private positiveConfig(name: string, fallback: number): number {
    const parsed = Number(this.config.get<string>(name, String(fallback)));
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
  }
}

const candidateSelect = {
  id: true,
  tenantId: true,
  professionalId: true,
  startsAt: true,
  endsAt: true,
  calendarEventId: true,
  calendarSyncVersion: true,
  version: true,
} as const;
