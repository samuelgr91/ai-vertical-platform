import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { CalendarService } from '../calendar/calendar.service';
import { safeErrorSummary } from '../common/security/safe-error';
import { CalendarOutboxCommand, Prisma } from '../generated/prisma/client';
import {
  CalendarCommandOperation,
  CalendarConflictType,
  CalendarOutboxStatus,
  CalendarSyncStatus,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import {
  deterministicGoogleEventId,
  eventDurationMins,
  isRetryableCalendarError,
  providerStatusCode,
} from './calendar-consistency.helpers';
import { CalendarConflictService } from './calendar-conflict.service';

@Injectable()
export class CalendarOutboxProcessor {
  private readonly logger = new Logger(CalendarOutboxProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly calendar: CalendarService,
    private readonly conflicts: CalendarConflictService,
    private readonly config: ConfigService,
  ) {}

  async drainOnce(tenantId?: string): Promise<number> {
    const limit = this.positiveConfig('CALENDAR_OUTBOX_BATCH_SIZE', 10);
    const claimed: CalendarOutboxCommand[] = [];
    for (let index = 0; index < limit; index += 1) {
      const command = await this.claimNext(randomUUID(), tenantId);
      if (!command) break;
      claimed.push(command);
    }
    await Promise.all(claimed.map((command) => this.processClaimed(command)));
    return claimed.length;
  }

  /**
   * Claims one command with a PostgreSQL lease. NOT EXISTS keeps later
   * generations of the same Event behind its oldest unfinished generation,
   * while SKIP LOCKED lets separate workers process different events in
   * parallel.
   */
  async claimNext(
    claimToken: string,
    tenantId?: string,
  ): Promise<CalendarOutboxCommand | null> {
    const leaseMs = this.positiveConfig(
      'CALENDAR_OUTBOX_LEASE_MS',
      60_000,
    );
    const tenantFilter = tenantId
      ? Prisma.sql`AND command."tenantId" = ${tenantId}::uuid`
      : Prisma.sql``;
    const rows = await this.prisma.$queryRaw<
      CalendarOutboxCommand[]
    >(Prisma.sql`
      WITH candidate AS (
        SELECT command.id
        FROM "calendar_outbox_commands" command
        WHERE (
          (
            command.status IN (
              ${CalendarOutboxStatus.PENDING}::"CalendarOutboxStatus",
              ${CalendarOutboxStatus.RETRY}::"CalendarOutboxStatus"
            )
            AND command."availableAt" <= CURRENT_TIMESTAMP
          )
          OR (
            command.status = ${CalendarOutboxStatus.PROCESSING}::"CalendarOutboxStatus"
            AND command."leaseExpiresAt" < CURRENT_TIMESTAMP
          )
        )
        ${tenantFilter}
        AND NOT EXISTS (
          SELECT 1
          FROM "calendar_outbox_commands" prior
          WHERE prior."eventId" = command."eventId"
            AND prior."aggregateVersion" < command."aggregateVersion"
            AND prior.status NOT IN (
              ${CalendarOutboxStatus.COMPLETED}::"CalendarOutboxStatus",
              ${CalendarOutboxStatus.CONFLICT}::"CalendarOutboxStatus",
              ${CalendarOutboxStatus.FAILED}::"CalendarOutboxStatus"
            )
        )
        ORDER BY command."createdAt" ASC, command."aggregateVersion" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE "calendar_outbox_commands" command
      SET status = ${CalendarOutboxStatus.PROCESSING}::"CalendarOutboxStatus",
          "attemptCount" = command."attemptCount" + 1,
          "claimedAt" = CURRENT_TIMESTAMP,
          "leaseExpiresAt" =
            CURRENT_TIMESTAMP + (${leaseMs} * INTERVAL '1 millisecond'),
          "claimedBy" = ${claimToken},
          "updatedAt" = CURRENT_TIMESTAMP
      FROM candidate
      WHERE command.id = candidate.id
      RETURNING command.*
    `);
    return rows[0] ?? null;
  }

  async processClaimed(command: CalendarOutboxCommand): Promise<void> {
    const event = await this.prisma.event.findFirst({
      where: { id: command.eventId, tenantId: command.tenantId },
      include: {
        contact: { select: { name: true } },
      },
    });
    if (!event) {
      await this.markFailed(command, 'EVENT_NOT_FOUND', false);
      return;
    }

    try {
      // A newer local cancellation may already supersede CREATE/UPDATE. The
      // corresponding DELETE generation follows in order and uses the same
      // deterministic id, so no stale event is created externally.
      if (
        event.status === 'cancelled' &&
        command.operation !== CalendarCommandOperation.DELETE
      ) {
        await this.markCompleted(command, event, null);
        return;
      }

      const externalId =
        event.calendarEventId ?? deterministicGoogleEventId(event.id);
      let mirrorResult: { googleEventId: string; htmlLink: string } | null =
        null;

      switch (command.operation) {
        case CalendarCommandOperation.CREATE:
          mirrorResult = await this.calendar.createGoogleEvent(
            command.tenantId,
            {
              title: event.title,
              startsAt: event.startsAt.toISOString(),
              durationMins: eventDurationMins(event),
              contactName: event.contact?.name,
              externalId,
            },
            event.professionalId ?? undefined,
          );
          break;
        case CalendarCommandOperation.UPDATE:
          await this.calendar.updateGoogleEvent(
            command.tenantId,
            externalId,
            {
              title: event.title,
              startsAt: event.startsAt.toISOString(),
              durationMins: eventDurationMins(event),
            },
            event.professionalId ?? undefined,
          );
          mirrorResult = {
            googleEventId: externalId,
            htmlLink: event.calendarEventLink ?? '',
          };
          break;
        case CalendarCommandOperation.DELETE:
          await this.calendar.deleteGoogleEvent(
            command.tenantId,
            externalId,
            event.professionalId ?? undefined,
          );
          mirrorResult = {
            googleEventId: externalId,
            htmlLink: event.calendarEventLink ?? '',
          };
          break;
      }

      await this.markCompleted(command, event, mirrorResult);
    } catch (error) {
      const status = providerStatusCode(error);
      if (
        command.operation === CalendarCommandOperation.UPDATE &&
        (status === 404 || status === 410)
      ) {
        await this.markConflict(
          command,
          event,
          CalendarConflictType.REMOTE_MISSING,
        );
        return;
      }
      await this.markFailed(
        command,
        safeErrorSummary(error),
        isRetryableCalendarError(error),
        event.status,
      );
    }
  }

  private async markCompleted(
    command: CalendarOutboxCommand,
    event: {
      id: string;
      tenantId: string;
      metadata: unknown;
      calendarSyncVersion: number;
      calendarSyncedVersion: number;
    },
    mirrorResult: { googleEventId: string; htmlLink: string } | null,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const owned = await tx.calendarOutboxCommand.updateMany({
        where: {
          id: command.id,
          tenantId: command.tenantId,
          status: CalendarOutboxStatus.PROCESSING,
          claimedBy: command.claimedBy,
          leaseExpiresAt: { gt: now },
        },
        data: {
          status: CalendarOutboxStatus.COMPLETED,
          completedAt: now,
          claimedAt: null,
          leaseExpiresAt: null,
          claimedBy: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });
      if (owned.count !== 1) return;

      const current = await tx.event.findFirst({
        where: { id: event.id, tenantId: event.tenantId },
        select: {
          status: true,
          metadata: true,
          calendarSyncVersion: true,
          calendarSyncedVersion: true,
        },
      });
      if (!current) return;
      let syncedVersion = Math.max(
        current.calendarSyncedVersion,
        command.aggregateVersion,
      );
      let status =
        current.calendarSyncVersion === command.aggregateVersion
          ? CalendarSyncStatus.SYNCED
          : CalendarSyncStatus.PENDING;

      // Older clients could replay DELETE on an already-cancelled Event,
      // producing several generations with the same final intent. One
      // successful deterministic delete satisfies every still-unclaimed
      // generation while the aggregate remains cancelled.
      if (
        command.operation === CalendarCommandOperation.DELETE &&
        current.status === 'cancelled' &&
        current.calendarSyncVersion > command.aggregateVersion
      ) {
        await tx.calendarOutboxCommand.updateMany({
          where: {
            tenantId: command.tenantId,
            eventId: command.eventId,
            aggregateVersion: {
              gt: command.aggregateVersion,
              lte: current.calendarSyncVersion,
            },
            status: {
              in: [CalendarOutboxStatus.PENDING, CalendarOutboxStatus.RETRY],
            },
          },
          data: {
            status: CalendarOutboxStatus.COMPLETED,
            completedAt: now,
            claimedAt: null,
            leaseExpiresAt: null,
            claimedBy: null,
            lastErrorCode: null,
            lastErrorMessage: null,
          },
        });
        syncedVersion = current.calendarSyncVersion;
        status = CalendarSyncStatus.SYNCED;
      }
      const metadata = (current.metadata ?? {}) as Record<string, unknown>;
      const nextMetadata = JSON.parse(
        JSON.stringify(
          mirrorResult
            ? {
                ...metadata,
                googleEventId: mirrorResult.googleEventId,
                ...(mirrorResult.htmlLink
                  ? { googleLink: mirrorResult.htmlLink }
                  : {}),
              }
            : metadata,
        ),
      ) as Prisma.InputJsonValue;
      const eventUpdated = await tx.event.updateMany({
        where: {
          id: event.id,
          tenantId: event.tenantId,
          calendarSyncVersion: current.calendarSyncVersion,
        },
        data: {
          calendarSyncedVersion: syncedVersion,
          calendarSyncStatus: status,
          calendarEventId:
            mirrorResult?.googleEventId ?? eventIdFromMetadata(metadata),
          calendarEventLink:
            mirrorResult?.htmlLink || linkFromMetadata(metadata),
          calendarLastSyncedAt: now,
          calendarLastCheckedAt: now,
          metadata: nextMetadata,
        },
      });
      if (eventUpdated.count === 1 && status === CalendarSyncStatus.SYNCED) {
        await this.conflicts.resolveOpen(event.tenantId, event.id, tx);
      }
    });
  }

  private async markConflict(
    command: CalendarOutboxCommand,
    event: { id: string; tenantId: string; startsAt: Date },
    type: CalendarConflictType,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const owned = await tx.calendarOutboxCommand.updateMany({
        where: {
          id: command.id,
          tenantId: command.tenantId,
          status: CalendarOutboxStatus.PROCESSING,
          claimedBy: command.claimedBy,
          leaseExpiresAt: { gt: now },
        },
        data: {
          status: CalendarOutboxStatus.CONFLICT,
          completedAt: now,
          claimedAt: null,
          leaseExpiresAt: null,
          claimedBy: null,
          lastErrorCode: type,
          lastErrorMessage: 'External calendar state requires review',
        },
      });
      if (owned.count !== 1) return;
      await tx.event.updateMany({
        where: {
          id: event.id,
          tenantId: event.tenantId,
          calendarSyncVersion: command.aggregateVersion,
        },
        data: {
          calendarSyncStatus: CalendarSyncStatus.CONFLICT,
          calendarLastCheckedAt: now,
        },
      });
      await this.conflicts.record(
        {
          tenantId: event.tenantId,
          eventId: event.id,
          type,
          localStartsAt: event.startsAt,
        },
        tx,
      );
    });
  }

  private async markFailed(
    command: CalendarOutboxCommand,
    errorCode: string,
    retryable: boolean,
    observedEventStatus?: string,
  ): Promise<void> {
    const now = new Date();
    const maxAttempts = this.positiveConfig('CALENDAR_OUTBOX_MAX_ATTEMPTS', 8);
    const willRetry = retryable && command.attemptCount < maxAttempts;
    const nextAttempt = new Date(
      now.getTime() +
        Math.min(
          15 * 60_000,
          1000 * 2 ** Math.max(0, command.attemptCount - 1),
        ),
    );
    const status = willRetry
      ? CalendarOutboxStatus.RETRY
      : CalendarOutboxStatus.FAILED;
    const eventStatus = willRetry
      ? CalendarSyncStatus.RETRY_PENDING
      : CalendarSyncStatus.FAILED;

    const updated = await this.prisma.$transaction(async (tx) => {
      const owned = await tx.calendarOutboxCommand.updateMany({
        where: {
          id: command.id,
          tenantId: command.tenantId,
          status: CalendarOutboxStatus.PROCESSING,
          claimedBy: command.claimedBy,
          leaseExpiresAt: { gt: now },
        },
        data: {
          status,
          availableAt: willRetry ? nextAttempt : now,
          completedAt: willRetry ? null : now,
          claimedAt: null,
          leaseExpiresAt: null,
          claimedBy: null,
          lastErrorCode: errorCode.slice(0, 64),
          lastErrorMessage: willRetry
            ? 'Calendar command scheduled for retry'
            : 'Calendar command exhausted its retry budget',
        },
      });
      if (owned.count !== 1) return false;

      let effectiveVersion = command.aggregateVersion;
      if (
        !willRetry &&
        command.operation === CalendarCommandOperation.DELETE &&
        observedEventStatus === 'cancelled'
      ) {
        const current = await tx.event.findFirst({
          where: {
            id: command.eventId,
            tenantId: command.tenantId,
            status: 'cancelled',
            calendarSyncVersion: { gte: command.aggregateVersion },
          },
          select: { calendarSyncVersion: true },
        });
        if (current) {
          effectiveVersion = current.calendarSyncVersion;
          await tx.calendarOutboxCommand.updateMany({
            where: {
              tenantId: command.tenantId,
              eventId: command.eventId,
              aggregateVersion: {
                gt: command.aggregateVersion,
                lte: effectiveVersion,
              },
              status: {
                in: [CalendarOutboxStatus.PENDING, CalendarOutboxStatus.RETRY],
              },
            },
            data: {
              status: CalendarOutboxStatus.FAILED,
              completedAt: now,
              claimedAt: null,
              leaseExpiresAt: null,
              claimedBy: null,
              lastErrorCode: errorCode.slice(0, 64),
              lastErrorMessage:
                'Equivalent Calendar delete exhausted its retry budget',
            },
          });
        }
      }

      await tx.event.updateMany({
        where: {
          id: command.eventId,
          tenantId: command.tenantId,
          calendarSyncVersion: effectiveVersion,
        },
        data: { calendarSyncStatus: eventStatus },
      });
      return true;
    });
    if (updated && !willRetry) {
      this.logger.error(
        `Calendar command ${command.id} failed permanently (${errorCode})`,
      );
    }
  }

  private positiveConfig(name: string, fallback: number): number {
    const parsed = Number(this.config.get<string>(name, String(fallback)));
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
  }
}

function eventIdFromMetadata(metadata: Record<string, unknown>): string | null {
  return typeof metadata.googleEventId === 'string'
    ? metadata.googleEventId
    : null;
}

function linkFromMetadata(metadata: Record<string, unknown>): string | null {
  return typeof metadata.googleLink === 'string' ? metadata.googleLink : null;
}
