import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { CalendarAuthorityService } from '../calendar/calendar-authority.service';
import { CalendarService } from '../calendar/calendar.service';
import { GoogleRemoteEventChange } from '../calendar/calendar.types';
import { GoogleCalendarService } from '../calendar/google-calendar.service';
import { safeErrorSummary } from '../common/security/safe-error';
import {
  GoogleCalendarConnection,
  Event as DbEvent,
  Prisma,
} from '../generated/prisma/client';
import {
  CalendarConflictStatus,
  CalendarConflictType,
  CalendarMutationAttemptStatus,
  CalendarCommandOperation,
  CalendarPatientNoticeType,
  CalendarRemoteEventSource,
  CalendarSyncStatus,
  EventRescheduleStatus,
  GoogleCalendarConnectionStatus,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class GoogleCalendarSyncService {
  private readonly logger = new Logger(GoogleCalendarSyncService.name);
  private discovered = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly calendar: CalendarService,
    private readonly google: GoogleCalendarService,
    private readonly authority: CalendarAuthorityService,
    private readonly config: ConfigService,
  ) {}

  async syncBatch(): Promise<number> {
    if (!this.discovered) {
      await this.calendar.discoverConfiguredConnections();
      this.discovered = true;
    }
    const batch = this.positive('GOOGLE_CALENDAR_SYNC_BATCH_SIZE', 10);
    const claims: GoogleCalendarConnection[] = [];
    for (let index = 0; index < batch; index += 1) {
      const claimed = await this.claimOne(randomUUID());
      if (!claimed) break;
      claims.push(claimed);
    }
    await Promise.all(claims.map((connection) => this.syncClaimed(connection)));
    return claims.length;
  }

  async syncOwnerNow(tenantId: string, professionalId?: string): Promise<void> {
    const connection = await this.calendar.getConnectionFor(
      tenantId,
      professionalId,
    );
    const claimToken = randomUUID();
    const now = new Date();
    const leaseMs = this.positive('GOOGLE_CALENDAR_SYNC_LEASE_MS', 60_000);
    const claimed = await this.prisma.googleCalendarConnection.updateMany({
      where: {
        id: connection.id,
        status: {
          notIn: [
            GoogleCalendarConnectionStatus.DISCONNECTED,
            GoogleCalendarConnectionStatus.REQUIRES_RECONNECT,
          ],
        },
        OR: [{ syncLeaseExpiresAt: null }, { syncLeaseExpiresAt: { lt: now } }],
      },
      data: {
        syncClaimedAt: now,
        syncLeaseExpiresAt: new Date(now.getTime() + leaseMs),
        syncClaimedBy: claimToken,
      },
    });
    if (claimed.count !== 1) {
      throw new Error('Google sync already in progress for this calendar');
    }
    await this.syncClaimed({
      ...connection,
      syncClaimedAt: now,
      syncLeaseExpiresAt: new Date(now.getTime() + leaseMs),
      syncClaimedBy: claimToken,
    });
    const result = await this.prisma.googleCalendarConnection.findUniqueOrThrow(
      {
        where: { id: connection.id },
        select: { status: true, lastErrorCode: true },
      },
    );
    if (result.status !== GoogleCalendarConnectionStatus.ACTIVE) {
      throw new Error(result.lastErrorCode ?? 'Google sync did not complete');
    }
  }

  async requestFromNotification(input: {
    channelId: string;
    resourceId: string;
    tokenHash: string;
  }): Promise<boolean> {
    const connection = await this.prisma.googleCalendarConnection.findFirst({
      where: {
        watchChannelId: input.channelId,
        watchResourceId: input.resourceId,
        status: {
          in: [
            GoogleCalendarConnectionStatus.ACTIVE,
            GoogleCalendarConnectionStatus.REQUIRES_FULL_SYNC,
            GoogleCalendarConnectionStatus.ERROR,
          ],
        },
      },
      select: { id: true, watchTokenHash: true },
    });
    if (
      !connection?.watchTokenHash ||
      !safeHashEqual(connection.watchTokenHash, input.tokenHash)
    ) {
      return false;
    }
    const now = new Date();
    const updated = await this.prisma.googleCalendarConnection.updateMany({
      where: { id: connection.id, watchTokenHash: connection.watchTokenHash },
      data: {
        lastNotificationAt: now,
        syncRequestedAt: now,
      },
    });
    return updated.count === 1;
  }

  private async claimOne(
    claimToken: string,
  ): Promise<GoogleCalendarConnection | null> {
    const fallbackMs = this.positive(
      'GOOGLE_CALENDAR_SYNC_FALLBACK_MS',
      60_000,
    );
    const leaseMs = this.positive('GOOGLE_CALENDAR_SYNC_LEASE_MS', 60_000);
    const rows = await this.prisma.$queryRaw<GoogleCalendarConnection[]>(
      Prisma.sql`
        WITH candidate AS (
          SELECT connection.id
          FROM "google_calendar_connections" connection
          WHERE connection.status NOT IN (
            ${GoogleCalendarConnectionStatus.DISCONNECTED}::"GoogleCalendarConnectionStatus",
            ${GoogleCalendarConnectionStatus.REQUIRES_RECONNECT}::"GoogleCalendarConnectionStatus"
          )
          AND (
            connection."fullSyncRequired" = true
            OR connection."syncRequestedAt" IS NOT NULL
            OR connection."lastSyncedAt" IS NULL
            OR connection."lastSyncedAt" < CURRENT_TIMESTAMP - (${fallbackMs} * INTERVAL '1 millisecond')
          )
          AND (
            connection."syncLeaseExpiresAt" IS NULL
            OR connection."syncLeaseExpiresAt" < CURRENT_TIMESTAMP
          )
          ORDER BY connection."syncRequestedAt" ASC NULLS LAST,
                   connection."lastSyncedAt" ASC NULLS FIRST
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        UPDATE "google_calendar_connections" connection
        SET "syncClaimedAt" = CURRENT_TIMESTAMP,
            "syncLeaseExpiresAt" = CURRENT_TIMESTAMP + (${leaseMs} * INTERVAL '1 millisecond'),
            "syncClaimedBy" = ${claimToken},
            "updatedAt" = CURRENT_TIMESTAMP
        FROM candidate
        WHERE connection.id = candidate.id
        RETURNING connection.*
      `,
    );
    return rows[0] ?? null;
  }

  private async syncClaimed(
    connection: GoogleCalendarConnection,
  ): Promise<void> {
    try {
      await this.performSync(connection, false);
    } catch (error) {
      let finalError: unknown = error;
      if (providerStatus(error) === 410) {
        await this.prisma.googleCalendarConnection.updateMany({
          where: { id: connection.id, syncClaimedBy: connection.syncClaimedBy },
          data: {
            syncToken: null,
            fullSyncRequired: true,
            status: GoogleCalendarConnectionStatus.REQUIRES_FULL_SYNC,
          },
        });
        try {
          await this.performSync({ ...connection, syncToken: null }, true);
          return;
        } catch (retryError) {
          finalError = retryError;
        }
      }
      const code =
        providerStatus(finalError) === 401
          ? 'GOOGLE_RECONNECT_REQUIRED'
          : 'GOOGLE_SYNC_FAILED';
      await this.prisma.googleCalendarConnection.updateMany({
        where: { id: connection.id, syncClaimedBy: connection.syncClaimedBy },
        data: {
          status:
            providerStatus(finalError) === 401
              ? GoogleCalendarConnectionStatus.REQUIRES_RECONNECT
              : GoogleCalendarConnectionStatus.ERROR,
          lastErrorCode: code,
          syncClaimedAt: null,
          syncLeaseExpiresAt: null,
          syncClaimedBy: null,
        },
      });
      this.logger.warn(
        `Google Calendar sync deferred for connection ${connection.id} (${safeErrorSummary(finalError)})`,
      );
    }
  }

  private async performSync(
    connection: GoogleCalendarConnection,
    forceFull: boolean,
  ): Promise<void> {
    const credentials = await this.calendar.getGoogleTokensFor(
      connection.tenantId,
      connection.professionalId ?? undefined,
    );
    let pageToken: string | undefined;
    let nextSyncToken: string | undefined;
    const syncToken =
      forceFull || connection.fullSyncRequired
        ? undefined
        : (connection.syncToken ?? undefined);
    const fullSync = !syncToken;
    const initialTimeMin = fullSync
      ? new Date(Date.now() - this.initialLookbackMs())
      : undefined;
    const seenActiveGoogleIds = new Set<string>();
    do {
      await this.renewClaim(connection);
      const page = await this.google.listEventChanges(
        credentials.accessToken,
        credentials.refreshToken,
        connection.calendarId,
        {
          syncToken,
          pageToken,
          initialTimeMin: initialTimeMin?.toISOString(),
        },
      );
      await this.renewClaim(connection);
      if (fullSync) {
        for (const item of page.items) {
          if (item.status !== 'cancelled') {
            seenActiveGoogleIds.add(item.googleEventId);
          }
        }
      }
      await this.applyPage(connection, page.items);
      pageToken = page.nextPageToken;
      nextSyncToken = page.nextSyncToken ?? nextSyncToken;
    } while (pageToken);

    if (!nextSyncToken) throw new Error('Google sync omitted nextSyncToken');
    if (fullSync && initialTimeMin) {
      await this.reconcileFullSnapshotOmissions(
        connection,
        initialTimeMin,
        seenActiveGoogleIds,
      );
    }
    const now = new Date();
    const finished = await this.prisma.googleCalendarConnection.updateMany({
      where: {
        id: connection.id,
        syncClaimedBy: connection.syncClaimedBy,
        syncLeaseExpiresAt: { gt: now },
      },
      data: {
        syncToken: nextSyncToken,
        fullSyncRequired: false,
        status: GoogleCalendarConnectionStatus.ACTIVE,
        lastSyncedAt: now,
        lastErrorCode: null,
        syncRequestedAt: null,
        syncClaimedAt: null,
        syncLeaseExpiresAt: null,
        syncClaimedBy: null,
      },
    });
    if (finished.count !== 1) {
      throw new Error('Google sync lease was lost before commit');
    }
  }

  /**
   * A 410 invalidates the incremental cursor. The replacement full snapshot
   * does not necessarily contain tombstones for events deleted before that
   * snapshot, so rows absent from the complete horizon must be converged too.
   * Reusing applyPage keeps expected provider deletes distinct from manual
   * deletes and preserves the same CAS/notice rules.
   */
  private async reconcileFullSnapshotOmissions(
    connection: GoogleCalendarConnection,
    initialTimeMin: Date,
    seenActiveGoogleIds: Set<string>,
  ): Promise<void> {
    const [projections, localEvents] = await Promise.all([
      this.prisma.googleCalendarRemoteEvent.findMany({
        where: {
          connectionId: connection.id,
          deletedAt: null,
          endsAt: { gt: initialTimeMin },
        },
        select: { googleEventId: true },
      }),
      this.prisma.event.findMany({
        where: {
          tenantId: connection.tenantId,
          professionalId: connection.professionalId,
          status: 'scheduled',
          calendarEventId: { not: null },
          calendarSyncStatus: {
            in: [CalendarSyncStatus.SYNCED, CalendarSyncStatus.CONFLICT],
          },
          OR: [
            { endsAt: { gt: initialTimeMin } },
            { endsAt: null, startsAt: { gte: initialTimeMin } },
          ],
        },
        select: { calendarEventId: true },
      }),
    ]);
    const omitted = new Set<string>();
    for (const row of projections) {
      if (!seenActiveGoogleIds.has(row.googleEventId)) {
        omitted.add(row.googleEventId);
      }
    }
    for (const row of localEvents) {
      if (
        row.calendarEventId &&
        !seenActiveGoogleIds.has(row.calendarEventId)
      ) {
        omitted.add(row.calendarEventId);
      }
    }
    if (omitted.size === 0) return;
    const observedAt = new Date().toISOString();
    await this.applyPage(
      connection,
      [...omitted].map((googleEventId) => ({
        googleEventId,
        status: 'cancelled',
        allDay: false,
        blocking: true,
        privateEvent: false,
        displayTitle: 'Ocupado no Google',
        updatedAt: observedAt,
      })),
    );
  }

  private async renewClaim(
    connection: GoogleCalendarConnection,
  ): Promise<void> {
    if (!connection.syncClaimedBy) {
      throw new Error('Google sync claim token is missing');
    }
    const now = new Date();
    const renewed = await this.prisma.googleCalendarConnection.updateMany({
      where: {
        id: connection.id,
        syncClaimedBy: connection.syncClaimedBy,
        syncLeaseExpiresAt: { gt: now },
      },
      data: {
        syncLeaseExpiresAt: new Date(
          now.getTime() +
            this.positive('GOOGLE_CALENDAR_SYNC_LEASE_MS', 60_000),
        ),
      },
    });
    if (renewed.count !== 1) {
      throw new Error('Google sync lease was lost');
    }
  }

  private async applyPage(
    connection: GoogleCalendarConnection,
    items: GoogleRemoteEventChange[],
  ): Promise<void> {
    if (items.length === 0) return;
    const googleIds = items.map((item) => item.googleEventId);
    const platformIds = items
      .map((item) => item.platformEventId)
      .filter((id): id is string => !!id && UUID_RE.test(id));
    const [initialEvents, projections, attempts] = await Promise.all([
      this.prisma.event.findMany({
        where: {
          tenantId: connection.tenantId,
          OR: [
            ...(platformIds.length ? [{ id: { in: platformIds } }] : []),
            { calendarEventId: { in: googleIds } },
          ],
        },
      }),
      this.prisma.googleCalendarRemoteEvent.findMany({
        where: {
          connectionId: connection.id,
          googleEventId: { in: googleIds },
        },
      }),
      this.prisma.calendarMutationAttempt.findMany({
        where: {
          tenantId: connection.tenantId,
          googleEventId: { in: googleIds },
        },
        select: {
          id: true,
          googleEventId: true,
          eventId: true,
          rescheduleId: true,
          expectedVersion: true,
          status: true,
          operation: true,
          reschedule: {
            select: {
              id: true,
              status: true,
              newStartsAt: true,
              newEndsAt: true,
              reservationEventId: true,
              reservationEventVersion: true,
            },
          },
        },
      }),
    ]);
    const loadedEventIds = new Set(initialEvents.map((event) => event.id));
    const missingEventIds = attempts
      .map((attempt) => attempt.eventId)
      .filter((eventId) => !loadedEventIds.has(eventId));
    // One additional batched query closes the crash-recovery case where the
    // provider event omitted extendedProperties. Never query once per item.
    const attemptEvents = missingEventIds.length
      ? await this.prisma.event.findMany({
          where: {
            tenantId: connection.tenantId,
            id: { in: missingEventIds },
          },
        })
      : [];
    const events = [...initialEvents, ...attemptEvents];
    const eventById = new Map(events.map((event) => [event.id, event]));
    const eventByGoogle = new Map(
      events
        .filter((event) => !!event.calendarEventId)
        .map((event) => [event.calendarEventId!, event]),
    );
    const projectionByGoogle = new Map(
      projections.map((projection) => [projection.googleEventId, projection]),
    );
    const attemptByGoogle = new Map(
      attempts.map((attempt) => [attempt.googleEventId, attempt]),
    );

    for (const item of items) {
      const attempt = attemptByGoogle.get(item.googleEventId);
      const local =
        (item.platformEventId
          ? eventById.get(item.platformEventId)
          : undefined) ??
        eventByGoogle.get(item.googleEventId) ??
        (attempt ? eventById.get(attempt.eventId) : undefined);
      const existing = projectionByGoogle.get(item.googleEventId);

      if (item.status === 'cancelled') {
        if (existing) {
          await this.prisma.googleCalendarRemoteEvent.update({
            where: { id: existing.id },
            data: {
              status: 'cancelled',
              deletedAt: new Date(),
              lastSeenAt: new Date(),
              etag: item.etag,
              remoteUpdatedAt: item.updatedAt
                ? new Date(item.updatedAt)
                : undefined,
            },
          });
        }
        if (local && local.status !== 'cancelled') {
          if (
            attempt?.operation === CalendarCommandOperation.DELETE &&
            (attempt.status === CalendarMutationAttemptStatus.PREPARED ||
              attempt.status === CalendarMutationAttemptStatus.PROVIDER_APPLIED)
          ) {
            await this.applyExpectedCancellation(
              connection,
              local,
              attempt.eventId,
            );
          } else {
            await this.applyManualCancellation(connection, local, item);
          }
        }
        continue;
      }
      if (!item.startsAt || !item.endsAt) continue;

      const source = local
        ? CalendarRemoteEventSource.PLATFORM
        : CalendarRemoteEventSource.EXTERNAL;
      await this.prisma.googleCalendarRemoteEvent.upsert({
        where: {
          connectionId_googleEventId: {
            connectionId: connection.id,
            googleEventId: item.googleEventId,
          },
        },
        create: {
          connectionId: connection.id,
          tenantId: connection.tenantId,
          professionalId: connection.professionalId,
          googleEventId: item.googleEventId,
          platformEventId: local?.id,
          source,
          status: item.status,
          startsAt: new Date(item.startsAt),
          endsAt: new Date(item.endsAt),
          allDay: item.allDay,
          blocking: item.blocking,
          privateEvent: item.privateEvent,
          displayTitle: item.displayTitle,
          etag: item.etag,
          remoteUpdatedAt: item.updatedAt
            ? new Date(item.updatedAt)
            : undefined,
        },
        update: {
          platformEventId: local?.id,
          source,
          status: item.status,
          startsAt: new Date(item.startsAt),
          endsAt: new Date(item.endsAt),
          allDay: item.allDay,
          blocking: item.blocking,
          privateEvent: item.privateEvent,
          displayTitle: item.displayTitle,
          etag: item.etag,
          remoteUpdatedAt: item.updatedAt
            ? new Date(item.updatedAt)
            : undefined,
          deletedAt: null,
          lastSeenAt: new Date(),
        },
      });
      if (local)
        await this.applyProviderState(connection, local, item, attempt);
    }
  }

  private async applyProviderState(
    connection: GoogleCalendarConnection,
    event: DbEvent,
    item: GoogleRemoteEventChange,
    attempt?: {
      id: string;
      eventId: string;
      rescheduleId: string | null;
      expectedVersion: number;
      status: CalendarMutationAttemptStatus;
      operation: CalendarCommandOperation;
      reschedule: {
        id: string;
        status: EventRescheduleStatus;
        newStartsAt: Date;
        newEndsAt: Date | null;
        reservationEventId: string;
        reservationEventVersion: number;
      } | null;
    },
  ): Promise<void> {
    if (!item.startsAt || !item.endsAt) return;
    const remoteStart = new Date(item.startsAt);
    const remoteEnd = new Date(item.endsAt);
    const sameTime =
      event.startsAt.getTime() === remoteStart.getTime() &&
      (event.endsAt ?? new Date(0)).getTime() === remoteEnd.getTime();
    const crashRecovery =
      event.status === 'reserved' &&
      attempt?.operation === CalendarCommandOperation.CREATE &&
      (attempt.status === CalendarMutationAttemptStatus.PREPARED ||
        attempt.status === CalendarMutationAttemptStatus.PROVIDER_APPLIED);
    const updateRecovery =
      attempt?.operation === CalendarCommandOperation.UPDATE &&
      (attempt.status === CalendarMutationAttemptStatus.PREPARED ||
        attempt.status === CalendarMutationAttemptStatus.PROVIDER_APPLIED) &&
      (!attempt.reschedule ||
        (attempt.reschedule.newStartsAt.getTime() === remoteStart.getTime() &&
          (attempt.reschedule.newEndsAt ?? remoteEnd).getTime() ===
            remoteEnd.getTime()));
    const systemRecovery = crashRecovery || updateRecovery;

    if (
      attempt?.status === CalendarMutationAttemptStatus.COMPENSATION_PENDING
    ) {
      // A failed request is actively restoring Google to the still-committed
      // PostgreSQL value. Keep the durable reference and expose recovery state;
      // adopting the transient provider value would turn a failed request into
      // a false business success.
      await this.prisma.event.updateMany({
        where: { id: event.id, tenantId: connection.tenantId },
        data: {
          calendarSyncStatus: CalendarSyncStatus.CONFLICT,
          calendarLastCheckedAt: new Date(),
        },
      });
      return;
    }

    if (sameTime && !systemRecovery) {
      await this.prisma.event.updateMany({
        where: { id: event.id, tenantId: connection.tenantId },
        data: { calendarLastCheckedAt: new Date() },
      });
      return;
    }

    const occurredAt = item.updatedAt ? new Date(item.updatedAt) : new Date();
    const fingerprint = noticeFingerprint(
      systemRecovery ? 'recovered' : 'moved',
      event.id,
      item.googleEventId,
      item.updatedAt ?? `${item.startsAt}:${item.endsAt}`,
    );
    await this.prisma.$transaction(async (tx) => {
      let collision = false;
      try {
        await this.authority.lockAndAssertLocalIntervalAvailable(tx, {
          tenantId: connection.tenantId,
          professionalId: event.professionalId ?? undefined,
          startsAt: remoteStart,
          endsAt: remoteEnd,
          ignoreLocalEventIds: [event.id],
        });
      } catch {
        // Google remains authoritative. Persist its exact time and surface the
        // local collision instead of silently retaining stale timestamps.
        collision = true;
      }
      const nextCalendarVersion =
        Math.max(event.calendarSyncVersion, event.calendarSyncedVersion) + 1;
      const changed = await tx.event.updateMany({
        where: {
          id: event.id,
          tenantId: connection.tenantId,
          version: event.version,
        },
        data: {
          startsAt: remoteStart,
          endsAt: remoteEnd,
          ...(crashRecovery
            ? { status: 'scheduled', reservedUntil: null }
            : {}),
          version: { increment: 1 },
          calendarEventId: item.googleEventId,
          calendarSyncStatus: collision
            ? CalendarSyncStatus.CONFLICT
            : CalendarSyncStatus.SYNCED,
          calendarSyncVersion: nextCalendarVersion,
          calendarSyncedVersion: nextCalendarVersion,
          calendarLastSyncedAt: new Date(),
          calendarLastCheckedAt: new Date(),
        },
      });
      if (changed.count !== 1) {
        const latest = await tx.event.findFirst({
          where: { id: event.id, tenantId: connection.tenantId },
          select: { startsAt: true, endsAt: true, status: true },
        });
        const latestEnd = latest?.endsAt ?? null;
        if (
          latest &&
          latest.startsAt.getTime() === remoteStart.getTime() &&
          latestEnd?.getTime() === remoteEnd.getTime() &&
          (!crashRecovery || latest.status === 'scheduled')
        ) {
          return;
        }
        // Never consume the provider sync token after losing the local CAS.
        // Retrying the same Google page is safe because projections/notices
        // are upserts and local mutations are version guarded.
        throw new Error('Google provider move lost its local version CAS');
      }
      if (collision) {
        const conflictFingerprint = noticeFingerprint(
          'slot-collision',
          event.id,
          item.googleEventId,
          `${item.startsAt}:${item.endsAt}`,
        );
        await tx.calendarSyncConflict.upsert({
          where: {
            tenantId_eventId_fingerprint: {
              tenantId: connection.tenantId,
              eventId: event.id,
              fingerprint: conflictFingerprint,
            },
          },
          create: {
            tenantId: connection.tenantId,
            eventId: event.id,
            type: CalendarConflictType.SLOT_COLLISION,
            fingerprint: conflictFingerprint,
            status: CalendarConflictStatus.OPEN,
            localStartsAt: event.startsAt,
            remoteStartsAt: remoteStart,
            details: { source: 'google_authoritative_sync' },
          },
          update: {
            status: CalendarConflictStatus.OPEN,
            lastDetectedAt: new Date(),
            resolvedAt: null,
          },
        });
      } else {
        await tx.calendarSyncConflict.updateMany({
          where: {
            tenantId: connection.tenantId,
            eventId: event.id,
            type: CalendarConflictType.SLOT_COLLISION,
            status: CalendarConflictStatus.OPEN,
          },
          data: {
            status: CalendarConflictStatus.RESOLVED,
            resolvedAt: new Date(),
          },
        });
      }
      if (systemRecovery && attempt) {
        await tx.calendarMutationAttempt.updateMany({
          where: {
            id: attempt.id,
            status: {
              in: [
                CalendarMutationAttemptStatus.PREPARED,
                CalendarMutationAttemptStatus.PROVIDER_APPLIED,
              ],
            },
          },
          data: {
            status: CalendarMutationAttemptStatus.COMMITTED,
            completedAt: new Date(),
            lastErrorCode: null,
          },
        });
        if (
          updateRecovery &&
          attempt.reschedule?.status === EventRescheduleStatus.PENDING
        ) {
          const released = await tx.event.updateMany({
            where: {
              id: attempt.reschedule.reservationEventId,
              tenantId: connection.tenantId,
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
              id: attempt.reschedule.id,
              tenantId: connection.tenantId,
              status: EventRescheduleStatus.PENDING,
            },
            data: {
              status: EventRescheduleStatus.CONFIRMED,
              completedAt: new Date(),
              originalEventVersion: event.version + 1,
              reservationEventVersion:
                attempt.reschedule.reservationEventVersion + released.count,
            },
          });
        }
      } else {
        const pending = await tx.eventReschedule.findFirst({
          where: {
            tenantId: connection.tenantId,
            originalEventId: event.id,
            status: EventRescheduleStatus.PENDING,
          },
          select: { id: true, reservationEventId: true },
        });
        if (pending) {
          await tx.event.updateMany({
            where: {
              id: pending.reservationEventId,
              tenantId: connection.tenantId,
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
              tenantId: connection.tenantId,
              status: EventRescheduleStatus.PENDING,
            },
            data: {
              status: EventRescheduleStatus.CONFLICT,
              completedAt: new Date(),
            },
          });
        }
        await tx.calendarPatientNotice.upsert({
          where: {
            tenantId_sourceFingerprint: {
              tenantId: connection.tenantId,
              sourceFingerprint: fingerprint,
            },
          },
          create: {
            tenantId: connection.tenantId,
            eventId: event.id,
            contactId: event.contactId,
            professionalId: event.professionalId,
            type: CalendarPatientNoticeType.MANUAL_RESCHEDULE,
            sourceFingerprint: fingerprint,
            previousStartsAt: event.startsAt,
            newStartsAt: remoteStart,
            reasonCode: 'GOOGLE_MANUAL_MOVE',
            occurredAt,
          },
          update: {},
        });
      }
    });
  }

  private async applyManualCancellation(
    connection: GoogleCalendarConnection,
    event: DbEvent,
    item: GoogleRemoteEventChange,
  ): Promise<void> {
    const occurredAt = item.updatedAt ? new Date(item.updatedAt) : new Date();
    const fingerprint = noticeFingerprint(
      'deleted',
      event.id,
      item.googleEventId,
      item.updatedAt ?? 'cancelled',
    );
    await this.prisma.$transaction(async (tx) => {
      const nextCalendarVersion =
        Math.max(event.calendarSyncVersion, event.calendarSyncedVersion) + 1;
      const metadata = (event.metadata ?? {}) as Record<string, unknown>;
      const cancelled = await tx.event.updateMany({
        where: {
          id: event.id,
          tenantId: connection.tenantId,
          version: event.version,
          status: { not: 'cancelled' },
        },
        data: {
          status: 'cancelled',
          reservedUntil: null,
          version: { increment: 1 },
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarSyncVersion: nextCalendarVersion,
          calendarSyncedVersion: nextCalendarVersion,
          calendarLastSyncedAt: new Date(),
          calendarLastCheckedAt: new Date(),
          metadata: {
            ...metadata,
            cancellationSource: 'google_manual',
            cancellationReason: 'not_provided',
            cancellationRecordedAt: occurredAt.toISOString(),
            previousStartsAt: event.startsAt.toISOString(),
          },
        },
      });
      if (cancelled.count !== 1) {
        const latest = await tx.event.findFirst({
          where: { id: event.id, tenantId: connection.tenantId },
          select: { status: true },
        });
        if (latest?.status === 'cancelled') return;
        throw new Error(
          'Google provider cancellation lost its local version CAS',
        );
      }

      const pending = await tx.eventReschedule.findFirst({
        where: {
          tenantId: connection.tenantId,
          originalEventId: event.id,
          status: EventRescheduleStatus.PENDING,
        },
        select: { id: true, reservationEventId: true },
      });
      if (pending) {
        await tx.event.updateMany({
          where: {
            id: pending.reservationEventId,
            tenantId: connection.tenantId,
            status: 'reserved',
          },
          data: {
            status: 'cancelled',
            reservedUntil: null,
            version: { increment: 1 },
          },
        });
        await tx.eventReschedule.update({
          where: { id: pending.id },
          data: {
            status: EventRescheduleStatus.CONFLICT,
            completedAt: new Date(),
          },
        });
      }

      await tx.calendarPatientNotice.upsert({
        where: {
          tenantId_sourceFingerprint: {
            tenantId: connection.tenantId,
            sourceFingerprint: fingerprint,
          },
        },
        create: {
          tenantId: connection.tenantId,
          eventId: event.id,
          contactId: event.contactId,
          professionalId: event.professionalId,
          type: CalendarPatientNoticeType.MANUAL_CANCELLATION,
          sourceFingerprint: fingerprint,
          previousStartsAt: event.startsAt,
          reasonCode: 'GOOGLE_MANUAL_DELETE_REASON_UNKNOWN',
          occurredAt,
        },
        update: {},
      });
    });
  }

  private async applyExpectedCancellation(
    connection: GoogleCalendarConnection,
    event: DbEvent,
    attemptEventId: string,
  ): Promise<void> {
    const now = new Date();
    const nextCalendarVersion =
      Math.max(event.calendarSyncVersion, event.calendarSyncedVersion) + 1;
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.event.updateMany({
        where: {
          id: event.id,
          tenantId: connection.tenantId,
          version: event.version,
          status: { not: 'cancelled' },
        },
        data: {
          status: 'cancelled',
          reservedUntil: null,
          version: { increment: 1 },
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarSyncVersion: nextCalendarVersion,
          calendarSyncedVersion: nextCalendarVersion,
          calendarLastSyncedAt: now,
          calendarLastCheckedAt: now,
        },
      });
      if (changed.count !== 1) {
        const latest = await tx.event.findFirst({
          where: { id: event.id, tenantId: connection.tenantId },
          select: { status: true },
        });
        if (latest?.status === 'cancelled') return;
        throw new Error(
          'Expected Google cancellation lost its local version CAS',
        );
      }
      await tx.calendarMutationAttempt.updateMany({
        where: {
          tenantId: connection.tenantId,
          eventId: attemptEventId,
          operation: CalendarCommandOperation.DELETE,
          status: {
            in: [
              CalendarMutationAttemptStatus.PREPARED,
              CalendarMutationAttemptStatus.PROVIDER_APPLIED,
            ],
          },
        },
        data: {
          status: CalendarMutationAttemptStatus.COMMITTED,
          completedAt: now,
          lastErrorCode: null,
        },
      });
    });
  }

  private initialLookbackMs(): number {
    return (
      this.positive('GOOGLE_CALENDAR_INITIAL_LOOKBACK_DAYS', 90) * 86_400_000
    );
  }

  private positive(name: string, fallback: number): number {
    const value = Number(this.config.get<string>(name, String(fallback)));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function noticeFingerprint(...parts: string[]): string {
  return createHash('sha256').update(parts.join('|'), 'utf8').digest('hex');
}

function providerStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = error as { code?: unknown; response?: { status?: unknown } };
  if (typeof value.code === 'number') return value.code;
  if (typeof value.response?.status === 'number') return value.response.status;
  return undefined;
}

function safeHashEqual(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(
    Buffer.from(expected, 'hex'),
    Buffer.from(actual, 'hex'),
  );
}
