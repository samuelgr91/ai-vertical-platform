import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { CalendarAuthorityService } from '../calendar/calendar-authority.service';
import { CalendarService } from '../calendar/calendar.service';
import { safeErrorSummary } from '../common/security/safe-error';
import { Prisma } from '../generated/prisma/client';
import {
  CalendarConflictStatus,
  CalendarConflictType,
  CalendarPatientNoticeType,
  CalendarSyncStatus,
  EventRescheduleStatus,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarConflictService } from './calendar-conflict.service';

interface ReconciliationCandidate {
  id: string;
  tenantId: string;
  professionalId: string | null;
  contactId: string | null;
  startsAt: Date;
  endsAt: Date | null;
  calendarEventId: string | null;
  calendarSyncVersion: number;
  calendarSyncedVersion: number;
  version: number;
  metadata: unknown;
}

@Injectable()
export class CalendarReconciliationService {
  private readonly logger = new Logger(CalendarReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly calendar: CalendarService,
    private readonly conflicts: CalendarConflictService,
    private readonly authority: CalendarAuthorityService,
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
        await this.acceptRemoteDeletion(event);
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
      const remoteEndsAt = new Date(remote.endsAt);
      await this.acceptRemoteMoveOrConflict(
        event,
        remoteStartsAt,
        Number.isNaN(remoteEndsAt.getTime()) ? undefined : remoteEndsAt,
      );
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
    remoteEndsAt?: Date,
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
          contactId: true,
          professionalId: true,
          calendarSyncVersion: true,
          calendarSyncedVersion: true,
          version: true,
        },
      });
      if (!current) return;

      const durationMs = current.endsAt
        ? Math.max(0, current.endsAt.getTime() - current.startsAt.getTime())
        : 30 * 60_000;
      const authoritativeEnd =
        remoteEndsAt ?? new Date(remoteStartsAt.getTime() + durationMs);
      let collision = false;
      try {
        await this.authority.lockAndAssertLocalIntervalAvailable(tx, {
          tenantId: event.tenantId,
          professionalId: current.professionalId ?? undefined,
          startsAt: remoteStartsAt,
          endsAt: authoritativeEnd,
          ignoreLocalEventIds: [current.id],
        });
      } catch {
        collision = true;
      }

      const nextVersion =
        Math.max(current.calendarSyncVersion, current.calendarSyncedVersion) +
        1;
      const now = new Date();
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
          endsAt: authoritativeEnd,
          calendarSyncVersion: nextVersion,
          calendarSyncedVersion: nextVersion,
          calendarSyncStatus: collision
            ? CalendarSyncStatus.CONFLICT
            : CalendarSyncStatus.SYNCED,
          calendarLastCheckedAt: now,
          calendarLastSyncedAt: now,
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) return;
      await this.releasePendingReschedule(tx, event.tenantId, event.id);
      await tx.calendarPatientNotice.upsert({
        where: {
          tenantId_sourceFingerprint: {
            tenantId: event.tenantId,
            sourceFingerprint: patientNoticeFingerprint(
              'fallback-move',
              event.id,
              event.calendarEventId ?? '',
              `${remoteStartsAt.toISOString()}:${authoritativeEnd.toISOString()}`,
            ),
          },
        },
        create: {
          tenantId: event.tenantId,
          eventId: event.id,
          contactId: current.contactId,
          professionalId: current.professionalId,
          type: CalendarPatientNoticeType.MANUAL_RESCHEDULE,
          sourceFingerprint: patientNoticeFingerprint(
            'fallback-move',
            event.id,
            event.calendarEventId ?? '',
            `${remoteStartsAt.toISOString()}:${authoritativeEnd.toISOString()}`,
          ),
          previousStartsAt: current.startsAt,
          newStartsAt: remoteStartsAt,
          reasonCode: 'GOOGLE_MANUAL_MOVE',
          occurredAt: now,
        },
        update: {},
      });
      await this.conflicts.record(
        {
          tenantId: event.tenantId,
          eventId: event.id,
          type: collision
            ? CalendarConflictType.SLOT_COLLISION
            : CalendarConflictType.REMOTE_TIME_CHANGED,
          localStartsAt: current.startsAt,
          remoteStartsAt,
          ...(collision
            ? {}
            : { resolution: 'accepted_remote_change' as const }),
        },
        tx,
      );
      if (!collision) {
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
      }
    });
  }

  private async acceptRemoteDeletion(
    event: ReconciliationCandidate,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const nextVersion =
        Math.max(event.calendarSyncVersion, event.calendarSyncedVersion) + 1;
      const metadata = (event.metadata ?? {}) as Record<string, unknown>;
      const updated = await tx.event.updateMany({
        where: {
          id: event.id,
          tenantId: event.tenantId,
          status: 'scheduled',
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarSyncVersion: event.calendarSyncVersion,
          version: event.version,
        },
        data: {
          status: 'cancelled',
          reservedUntil: null,
          version: { increment: 1 },
          calendarSyncVersion: nextVersion,
          calendarSyncedVersion: nextVersion,
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarLastCheckedAt: now,
          calendarLastSyncedAt: now,
          metadata: {
            ...metadata,
            cancellationSource: 'google_manual',
            cancellationReason: 'not_provided',
            cancellationRecordedAt: now.toISOString(),
            previousStartsAt: event.startsAt.toISOString(),
          },
        },
      });
      if (updated.count !== 1) return;
      await this.releasePendingReschedule(tx, event.tenantId, event.id);
      const fingerprint = patientNoticeFingerprint(
        'fallback-delete',
        event.id,
        event.calendarEventId ?? '',
      );
      await tx.calendarPatientNotice.upsert({
        where: {
          tenantId_sourceFingerprint: {
            tenantId: event.tenantId,
            sourceFingerprint: fingerprint,
          },
        },
        create: {
          tenantId: event.tenantId,
          eventId: event.id,
          contactId: event.contactId,
          professionalId: event.professionalId,
          type: CalendarPatientNoticeType.MANUAL_CANCELLATION,
          sourceFingerprint: fingerprint,
          previousStartsAt: event.startsAt,
          reasonCode: 'GOOGLE_MANUAL_DELETE_REASON_UNKNOWN',
          occurredAt: now,
        },
        update: {},
      });
      await this.conflicts.record(
        {
          tenantId: event.tenantId,
          eventId: event.id,
          type: CalendarConflictType.REMOTE_MISSING,
          localStartsAt: event.startsAt,
          remoteStartsAt: null,
          resolution: 'accepted_remote_change',
        },
        tx,
      );
    });
  }

  private async releasePendingReschedule(
    tx: Prisma.TransactionClient,
    tenantId: string,
    eventId: string,
  ): Promise<void> {
    const pending = await tx.eventReschedule.findFirst({
      where: {
        tenantId,
        originalEventId: eventId,
        status: EventRescheduleStatus.PENDING,
      },
      select: { id: true, reservationEventId: true },
    });
    if (!pending) return;
    await tx.event.updateMany({
      where: {
        id: pending.reservationEventId,
        tenantId,
        status: 'reserved',
      },
      data: {
        status: 'cancelled',
        reservedUntil: null,
        version: { increment: 1 },
      },
    });
    await tx.eventReschedule.updateMany({
      where: {
        id: pending.id,
        tenantId,
        status: EventRescheduleStatus.PENDING,
      },
      data: {
        status: EventRescheduleStatus.CONFLICT,
        completedAt: new Date(),
      },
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
  contactId: true,
  startsAt: true,
  endsAt: true,
  calendarEventId: true,
  calendarSyncVersion: true,
  calendarSyncedVersion: true,
  version: true,
  metadata: true,
} as const;

function patientNoticeFingerprint(...parts: string[]): string {
  return createHash('sha256').update(parts.join('|'), 'utf8').digest('hex');
}
