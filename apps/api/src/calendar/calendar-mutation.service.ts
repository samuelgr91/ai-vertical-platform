import { createHash } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  deterministicGoogleEventId,
  eventDurationMins,
} from '../calendar-consistency/calendar-consistency.helpers';
import { Prisma } from '../generated/prisma/client';
import {
  CalendarCommandOperation,
  CalendarMutationAttemptStatus,
  CalendarSyncStatus,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarAuthorityService } from './calendar-authority.service';
import { CalendarService } from './calendar.service';

export type CalendarEventRecord = {
  id: string;
  tenantId: string;
  contactId: string | null;
  professionalId: string | null;
  title: string;
  type: string | null;
  startsAt: Date;
  endsAt: Date | null;
  status: string;
  reservedUntil: Date | null;
  version: number;
  calendarSyncVersion: number;
  calendarSyncedVersion: number;
  calendarEventId: string | null;
  contact: { id: string; name: string; phone: string | null } | null;
  professional: { name: string } | null;
  metadata: unknown;
};

export type CalendarUpdatePatch = {
  title?: string;
  startsAt?: Date;
  endsAt?: Date;
  ignoreLocalEventIds?: string[];
  rescheduleId?: string;
};

export type CalendarUpdateCommitContext = {
  connected: boolean;
  startsAt: Date;
  endsAt: Date;
  googleEventId: string | null;
  attemptId: string | null;
  nextCalendarVersion: number | null;
};

type CalendarUpdateCommit<T> = (
  tx: Prisma.TransactionClient,
  context: CalendarUpdateCommitContext,
) => Promise<T>;

/**
 * Applies Google-backed scheduling mutations as a provider-first saga.
 *
 * A successful API response is emitted only after Google contains the exact
 * authoritative state and PostgreSQL has committed the corresponding local
 * transition. The durable attempt row closes the crash window and retains the
 * event/reschedule reference until a failed provider write is compensated.
 */
@Injectable()
export class CalendarMutationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calendar: CalendarService,
    private readonly authority: CalendarAuthorityService,
  ) {}

  async confirmReservation(
    reservation: CalendarEventRecord,
  ): Promise<CalendarEventRecord> {
    const endsAt = reservation.endsAt ?? defaultEnd(reservation.startsAt);
    return this.authority.withAuthority(
      {
        tenantId: reservation.tenantId,
        professionalId: reservation.professionalId ?? undefined,
        startsAt: reservation.startsAt,
      },
      async ({ connected }) => {
        if (!connected) return this.commitInternalReservation(reservation);

        await this.authority.assertIntervalAvailable({
          tenantId: reservation.tenantId,
          professionalId: reservation.professionalId ?? undefined,
          startsAt: reservation.startsAt,
          endsAt,
          ignoreLocalEventIds: [reservation.id],
        });

        const googleEventId = deterministicGoogleEventId(reservation.id);
        const attempt = await this.prepareAttempt(
          reservation,
          googleEventId,
          CalendarCommandOperation.CREATE,
        );
        if (attempt.status === CalendarMutationAttemptStatus.COMMITTED) {
          return this.loadEvent(reservation.tenantId, reservation.id);
        }
        this.assertCompensationNotPending(attempt.status);

        let providerWriteAttempted = false;
        let providerApplied =
          attempt.status === CalendarMutationAttemptStatus.PROVIDER_APPLIED &&
          (await this.remoteMatches(
            reservation,
            googleEventId,
            reservation.startsAt,
            endsAt,
            true,
          ));
        try {
          if (!providerApplied) {
            providerWriteAttempted = true;
            await this.calendar.createGoogleEvent(
              reservation.tenantId,
              {
                title: reservation.title,
                startsAt: reservation.startsAt.toISOString(),
                durationMins: eventDurationMins(reservation),
                contactName: reservation.contact?.name,
                externalId: googleEventId,
                platformEventId: reservation.id,
              },
              reservation.professionalId ?? undefined,
            );
            providerApplied = true;
          }
          await this.markProviderApplied(attempt.id);

          if (
            !(await this.remoteMatches(
              reservation,
              googleEventId,
              reservation.startsAt,
              endsAt,
              true,
            ))
          ) {
            throw new ConflictException({
              code: 'GOOGLE_CALENDAR_CONFIRMATION_MISMATCH',
              message: 'O Google não confirmou o evento esperado.',
            });
          }

          // Google accepts overlapping events. A second read catches a manual
          // or concurrent event created between preflight and insertion.
          await this.authority.assertIntervalAvailable({
            tenantId: reservation.tenantId,
            professionalId: reservation.professionalId ?? undefined,
            startsAt: reservation.startsAt,
            endsAt,
            ignoreLocalEventIds: [reservation.id],
            ignoreGoogleEventIds: [googleEventId],
          });

          return await this.commitGoogleReservation(
            reservation,
            googleEventId,
            attempt.id,
          );
        } catch (error) {
          if (!providerApplied) {
            providerApplied = await this.remoteMatches(
              reservation,
              googleEventId,
              reservation.startsAt,
              endsAt,
              true,
            );
          }
          if (providerApplied || providerWriteAttempted) {
            const compensated = await this.compensateCreate(
              reservation,
              googleEventId,
            );
            await this.markCompensationResult(
              attempt.id,
              compensated,
              'GOOGLE_CREATE_COMPENSATED',
              'GOOGLE_DELETE_COMPENSATION_PENDING',
            );
          } else {
            await this.markFailed(attempt.id, 'GOOGLE_CREATE_FAILED');
          }
          this.rethrowOrUnavailable(
            error,
            'GOOGLE_CALENDAR_CONFIRMATION_FAILED',
            'Não foi possível confirmar o horário no Google.',
          );
        }
      },
    );
  }

  async verifyScheduled(
    event: CalendarEventRecord,
  ): Promise<CalendarEventRecord> {
    return this.authority.withAuthority(
      {
        tenantId: event.tenantId,
        professionalId: event.professionalId ?? undefined,
        startsAt: event.startsAt,
      },
      async ({ connected }) => {
        if (!connected) return event;
        const googleEventId =
          event.calendarEventId ?? deterministicGoogleEventId(event.id);
        let remote;
        try {
          remote = await this.calendar.getGoogleEvent(
            event.tenantId,
            googleEventId,
            event.professionalId ?? undefined,
          );
        } catch {
          throw new ServiceUnavailableException({
            code: 'GOOGLE_CALENDAR_UNAVAILABLE',
            message: 'Não foi possível verificar a confirmação no Google.',
          });
        }
        if (!remote) {
          throw new ConflictException({
            code: 'GOOGLE_APPOINTMENT_MISSING',
            message: 'A consulta não existe mais na agenda do Google.',
          });
        }
        const expectedEnd = event.endsAt ?? defaultEnd(event.startsAt);
        if (
          new Date(remote.startsAt).getTime() !== event.startsAt.getTime() ||
          new Date(remote.endsAt).getTime() !== expectedEnd.getTime()
        ) {
          throw new ConflictException({
            code: 'GOOGLE_APPOINTMENT_CHANGED',
            message: 'A consulta foi alterada na agenda do Google.',
          });
        }
        return event;
      },
    );
  }

  async cancelScheduled(
    event: CalendarEventRecord,
  ): Promise<CalendarEventRecord> {
    return this.authority.withAuthority(
      {
        tenantId: event.tenantId,
        professionalId: event.professionalId ?? undefined,
        startsAt: event.startsAt,
      },
      async ({ connected }) => {
        if (!connected) return this.commitInternalCancellation(event);
        const googleEventId =
          event.calendarEventId ?? deterministicGoogleEventId(event.id);
        const attempt = await this.prepareAttempt(
          event,
          googleEventId,
          CalendarCommandOperation.DELETE,
        );
        if (attempt.status === CalendarMutationAttemptStatus.COMMITTED) {
          return this.loadEvent(event.tenantId, event.id);
        }

        try {
          const remote = await this.calendar.getGoogleEvent(
            event.tenantId,
            googleEventId,
            event.professionalId ?? undefined,
          );
          if (remote) {
            await this.calendar.deleteGoogleEvent(
              event.tenantId,
              googleEventId,
              event.professionalId ?? undefined,
            );
          }
          if (
            await this.calendar.getGoogleEvent(
              event.tenantId,
              googleEventId,
              event.professionalId ?? undefined,
            )
          ) {
            throw new ServiceUnavailableException({
              code: 'GOOGLE_CALENDAR_DELETE_NOT_VISIBLE',
              message: 'O cancelamento ainda não foi confirmado pelo Google.',
            });
          }
          await this.markProviderApplied(attempt.id);
          return await this.commitGoogleCancellation(event, attempt.id);
        } catch (error) {
          // Do not recreate a deleted appointment: cancellation was the
          // intended mutation. PROVIDER_APPLIED remains durable so incremental
          // sync can converge PostgreSQL if the local commit failed.
          let remoteAbsent = false;
          try {
            remoteAbsent =
              (await this.calendar.getGoogleEvent(
                event.tenantId,
                googleEventId,
                event.professionalId ?? undefined,
              )) === null;
          } catch {
            // Ambiguous provider result: keep a durable recovery reference.
          }
          if (remoteAbsent) {
            await this.markProviderApplied(attempt.id);
          } else {
            await this.markProviderApplied(attempt.id);
          }
          this.rethrowOrUnavailable(
            error,
            'GOOGLE_CALENDAR_CANCELLATION_FAILED',
            'Não foi possível confirmar o cancelamento no Google.',
          );
        }
      },
    );
  }

  async updateScheduled(
    event: CalendarEventRecord,
    patch: CalendarUpdatePatch,
  ): Promise<CalendarEventRecord> {
    return this.updateScheduledWithCommit(event, patch, async (tx, context) =>
      this.commitUpdateInTransaction(tx, event, patch, context),
    );
  }

  /**
   * Reusable provider-first update primitive. Rescheduling supplies a commit
   * callback that moves the original appointment, releases its replacement
   * hold, stores idempotency output and settles EventReschedule atomically.
   */
  async updateScheduledWithCommit<T>(
    event: CalendarEventRecord,
    patch: CalendarUpdatePatch,
    commit: CalendarUpdateCommit<T>,
    options?: { findReplay?: () => Promise<T | null> },
  ): Promise<T> {
    const startsAt = patch.startsAt ?? event.startsAt;
    const oldEnd = event.endsAt ?? defaultEnd(event.startsAt);
    const durationMs = oldEnd.getTime() - event.startsAt.getTime();
    const endsAt = patch.endsAt ?? new Date(startsAt.getTime() + durationMs);

    return this.authority.withAuthority(
      {
        tenantId: event.tenantId,
        professionalId: event.professionalId ?? undefined,
        startsAt,
      },
      async ({ connected }) => {
        const replay = await options?.findReplay?.();
        if (replay !== undefined && replay !== null) return replay;
        if (!connected) {
          return this.prisma.$transaction(
            (tx) =>
              commit(tx, {
                connected: false,
                startsAt,
                endsAt,
                googleEventId: null,
                attemptId: null,
                nextCalendarVersion: null,
              }),
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          );
        }

        const googleEventId =
          event.calendarEventId ?? deterministicGoogleEventId(event.id);
        const ignoredLocal = [event.id, ...(patch.ignoreLocalEventIds ?? [])];
        await this.authority.assertIntervalAvailable({
          tenantId: event.tenantId,
          professionalId: event.professionalId ?? undefined,
          startsAt,
          endsAt,
          ignoreLocalEventIds: ignoredLocal,
          ignoreGoogleEventIds: [googleEventId],
        });

        const target = {
          ...event,
          startsAt,
          endsAt,
          title: patch.title ?? event.title,
        };
        const attempt = await this.prepareAttempt(
          target,
          googleEventId,
          CalendarCommandOperation.UPDATE,
          patch.rescheduleId,
        );
        if (attempt.status === CalendarMutationAttemptStatus.COMMITTED) {
          throw new ConflictException({
            code: 'CALENDAR_MUTATION_ALREADY_COMMITTED',
            message: 'A alteração já foi concluída; releia o estado atual.',
          });
        }
        this.assertCompensationNotPending(attempt.status);

        let providerWriteAttempted = false;
        let providerApplied =
          attempt.status === CalendarMutationAttemptStatus.PROVIDER_APPLIED &&
          (await this.remoteMatches(event, googleEventId, startsAt, endsAt));
        try {
          if (!providerApplied) {
            providerWriteAttempted = true;
            await this.calendar.updateGoogleEvent(
              event.tenantId,
              googleEventId,
              {
                title: patch.title,
                startsAt: startsAt.toISOString(),
                durationMins: Math.max(
                  1,
                  Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000),
                ),
              },
              event.professionalId ?? undefined,
            );
            providerApplied = true;
          }
          await this.markProviderApplied(attempt.id);
          if (
            !(await this.remoteMatches(event, googleEventId, startsAt, endsAt))
          ) {
            throw new ServiceUnavailableException({
              code: 'GOOGLE_CALENDAR_UPDATE_MISMATCH',
              message: 'A alteração não foi confirmada pelo Google.',
            });
          }
          await this.authority.assertIntervalAvailable({
            tenantId: event.tenantId,
            professionalId: event.professionalId ?? undefined,
            startsAt,
            endsAt,
            ignoreLocalEventIds: ignoredLocal,
            ignoreGoogleEventIds: [googleEventId],
          });

          const nextCalendarVersion =
            Math.max(event.calendarSyncVersion, event.calendarSyncedVersion) +
            1;
          return await this.prisma.$transaction(
            async (tx) => {
              await this.authority.lockAndAssertLocalIntervalAvailable(tx, {
                tenantId: event.tenantId,
                professionalId: event.professionalId ?? undefined,
                startsAt,
                endsAt,
                ignoreLocalEventIds: ignoredLocal,
              });
              const result = await commit(tx, {
                connected: true,
                startsAt,
                endsAt,
                googleEventId,
                attemptId: attempt.id,
                nextCalendarVersion,
              });
              await tx.calendarMutationAttempt.update({
                where: { id: attempt.id },
                data: {
                  status: CalendarMutationAttemptStatus.COMMITTED,
                  completedAt: new Date(),
                  lastErrorCode: null,
                },
              });
              return result;
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          );
        } catch (error) {
          if (!providerApplied) {
            providerApplied = await this.remoteMatches(
              event,
              googleEventId,
              startsAt,
              endsAt,
            );
          }
          if (providerApplied || providerWriteAttempted) {
            const compensated = await this.compensateUpdate(
              event,
              googleEventId,
            );
            await this.markCompensationResult(
              attempt.id,
              compensated,
              'GOOGLE_UPDATE_COMPENSATED',
              'GOOGLE_UPDATE_COMPENSATION_PENDING',
            );
          } else {
            await this.markFailed(attempt.id, 'GOOGLE_UPDATE_FAILED');
          }
          this.rethrowOrUnavailable(
            error,
            'GOOGLE_CALENDAR_UPDATE_FAILED',
            'Não foi possível confirmar a alteração no Google.',
          );
        }
      },
    );
  }

  async recoverPendingCompensations(limit = 25): Promise<number> {
    const attempts = await this.prisma.calendarMutationAttempt.findMany({
      where: { status: CalendarMutationAttemptStatus.COMPENSATION_PENDING },
      include: {
        event: {
          include: {
            contact: { select: { id: true, name: true, phone: true } },
            professional: { select: { name: true } },
          },
        },
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    for (const attempt of attempts) {
      const event = attempt.event as CalendarEventRecord;
      const compensated =
        attempt.operation === CalendarCommandOperation.CREATE
          ? await this.compensateCreate(event, attempt.googleEventId)
          : attempt.operation === CalendarCommandOperation.UPDATE
            ? await this.compensateUpdate(event, attempt.googleEventId)
            : false;
      if (compensated) {
        await this.prisma.calendarMutationAttempt.updateMany({
          where: {
            id: attempt.id,
            status: CalendarMutationAttemptStatus.COMPENSATION_PENDING,
          },
          data: {
            status: CalendarMutationAttemptStatus.FAILED,
            lastErrorCode: `GOOGLE_${attempt.operation}_COMPENSATED`,
            completedAt: new Date(),
          },
        });
      }
    }
    const pendingDeletes = await this.prisma.calendarMutationAttempt.findMany({
      where: {
        status: CalendarMutationAttemptStatus.PROVIDER_APPLIED,
        operation: CalendarCommandOperation.DELETE,
      },
      include: {
        event: {
          include: {
            contact: { select: { id: true, name: true, phone: true } },
            professional: { select: { name: true } },
          },
        },
      },
      orderBy: { updatedAt: 'asc' },
      take: Math.max(0, limit - attempts.length),
    });
    for (const attempt of pendingDeletes) {
      const event = attempt.event as CalendarEventRecord;
      if (event.status === 'cancelled') {
        await this.prisma.calendarMutationAttempt.updateMany({
          where: {
            id: attempt.id,
            status: CalendarMutationAttemptStatus.PROVIDER_APPLIED,
          },
          data: {
            status: CalendarMutationAttemptStatus.COMMITTED,
            completedAt: new Date(),
            lastErrorCode: null,
          },
        });
        continue;
      }
      try {
        await this.cancelScheduled(event);
      } catch {
        // Keep PROVIDER_APPLIED: the next pass retries the desired deletion,
        // while incremental sync may independently converge the same event.
      }
    }
    return attempts.length + pendingDeletes.length;
  }

  private async prepareAttempt(
    event: CalendarEventRecord,
    googleEventId: string,
    operation: CalendarCommandOperation,
    rescheduleId?: string,
  ) {
    const attemptKey = `calendar:${operation.toLowerCase()}:${event.id}:${event.version}`;
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          operation,
          eventId: event.id,
          version: event.version,
          startsAt: event.startsAt.toISOString(),
          endsAt: (event.endsAt ?? defaultEnd(event.startsAt)).toISOString(),
          title: event.title,
          professionalId: event.professionalId,
          rescheduleId: rescheduleId ?? null,
        }),
      )
      .digest('hex');
    const existing = await this.prisma.calendarMutationAttempt.findUnique({
      where: {
        tenantId_attemptKey: { tenantId: event.tenantId, attemptKey },
      },
    });
    if (existing) {
      const terminal =
        existing.status === CalendarMutationAttemptStatus.FAILED ||
        existing.status === CalendarMutationAttemptStatus.CONFLICT;
      if (terminal) {
        // A fully failed/compensated command must not make this event version
        // unusable forever. Claim the single version-scoped attempt with CAS:
        // one new payload may proceed, while a concurrent different payload
        // observes the winner and fails before touching Google.
        await this.prisma.calendarMutationAttempt.updateMany({
          where: {
            id: existing.id,
            requestHash: existing.requestHash,
            status: {
              in: [
                CalendarMutationAttemptStatus.FAILED,
                CalendarMutationAttemptStatus.CONFLICT,
              ],
            },
          },
          data: {
            requestHash,
            operation,
            expectedVersion: event.version,
            googleEventId,
            rescheduleId: rescheduleId ?? null,
            status: CalendarMutationAttemptStatus.PREPARED,
            lastErrorCode: null,
            completedAt: null,
          },
        });
        const current =
          await this.prisma.calendarMutationAttempt.findUniqueOrThrow({
            where: { id: existing.id },
          });
        if (current.requestHash !== requestHash) {
          this.throwAttemptKeyReused();
        }
        // `claimed.count === 0` is an idempotent same-payload race. The
        // calendar/day lock serializes its provider execution.
        return current;
      }
      if (existing.requestHash !== requestHash) {
        this.throwAttemptKeyReused();
      }
      return existing;
    }
    return this.prisma.calendarMutationAttempt.create({
      data: {
        tenantId: event.tenantId,
        eventId: event.id,
        rescheduleId,
        attemptKey,
        operation,
        requestHash,
        expectedVersion: event.version,
        googleEventId,
      },
    });
  }

  private throwAttemptKeyReused(): never {
    throw new ConflictException({
      code: 'CALENDAR_ATTEMPT_KEY_REUSED',
      message: 'A tentativa de agenda foi reutilizada com outro conteúdo.',
    });
  }

  private async commitGoogleReservation(
    reservation: CalendarEventRecord,
    googleEventId: string,
    attemptId: string,
  ): Promise<CalendarEventRecord> {
    const now = new Date();
    const nextCalendarVersion = reservation.calendarSyncVersion + 1;
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.event.updateMany({
        where: {
          id: reservation.id,
          tenantId: reservation.tenantId,
          status: 'reserved',
          version: reservation.version,
          reservedUntil: { gt: now },
        },
        data: {
          status: 'scheduled',
          reservedUntil: null,
          endsAt: reservation.endsAt ?? defaultEnd(reservation.startsAt),
          version: { increment: 1 },
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarSyncVersion: nextCalendarVersion,
          calendarSyncedVersion: nextCalendarVersion,
          calendarEventId: googleEventId,
          calendarLastSyncedAt: now,
          calendarLastCheckedAt: now,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException({
          code: 'RESERVATION_CHANGED_DURING_CONFIRMATION',
          message: 'A pré-reserva mudou durante a confirmação.',
        });
      }
      await tx.calendarMutationAttempt.update({
        where: { id: attemptId },
        data: {
          status: CalendarMutationAttemptStatus.COMMITTED,
          lastErrorCode: null,
          completedAt: now,
        },
      });
      return tx.event.findUniqueOrThrow({
        where: { id: reservation.id },
        include: eventInclude,
      });
    });
  }

  private async commitInternalReservation(
    reservation: CalendarEventRecord,
  ): Promise<CalendarEventRecord> {
    const updated = await this.prisma.event.updateMany({
      where: {
        id: reservation.id,
        tenantId: reservation.tenantId,
        status: 'reserved',
        version: reservation.version,
        reservedUntil: { gt: new Date() },
      },
      data: {
        status: 'scheduled',
        reservedUntil: null,
        endsAt: reservation.endsAt ?? defaultEnd(reservation.startsAt),
        version: { increment: 1 },
      },
    });
    if (updated.count !== 1) {
      throw new ConflictException('A pré-reserva mudou ou expirou.');
    }
    return this.loadEvent(reservation.tenantId, reservation.id);
  }

  private async commitGoogleCancellation(
    event: CalendarEventRecord,
    attemptId: string,
  ): Promise<CalendarEventRecord> {
    const now = new Date();
    const nextCalendarVersion =
      Math.max(event.calendarSyncVersion, event.calendarSyncedVersion) + 1;
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.event.updateMany({
        where: {
          id: event.id,
          tenantId: event.tenantId,
          status: { not: 'cancelled' },
          version: event.version,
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
        throw new ConflictException('A consulta mudou durante o cancelamento.');
      }
      await tx.calendarMutationAttempt.update({
        where: { id: attemptId },
        data: {
          status: CalendarMutationAttemptStatus.COMMITTED,
          completedAt: now,
          lastErrorCode: null,
        },
      });
      return tx.event.findUniqueOrThrow({
        where: { id: event.id },
        include: eventInclude,
      });
    });
  }

  private async commitInternalCancellation(
    event: CalendarEventRecord,
  ): Promise<CalendarEventRecord> {
    const changed = await this.prisma.event.updateMany({
      where: { id: event.id, tenantId: event.tenantId, version: event.version },
      data: {
        status: 'cancelled',
        reservedUntil: null,
        version: { increment: 1 },
      },
    });
    if (changed.count !== 1) throw new ConflictException('A consulta mudou.');
    return this.loadEvent(event.tenantId, event.id);
  }

  private async commitUpdateInTransaction(
    tx: Prisma.TransactionClient,
    event: CalendarEventRecord,
    patch: CalendarUpdatePatch,
    context: CalendarUpdateCommitContext,
  ): Promise<CalendarEventRecord> {
    if (!context.connected) {
      await this.authority.lockAndAssertLocalIntervalAvailable(tx, {
        tenantId: event.tenantId,
        professionalId: event.professionalId ?? undefined,
        startsAt: context.startsAt,
        endsAt: context.endsAt,
        ignoreLocalEventIds: [event.id, ...(patch.ignoreLocalEventIds ?? [])],
      });
    }
    const changed = await tx.event.updateMany({
      where: { id: event.id, tenantId: event.tenantId, version: event.version },
      data: {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        startsAt: context.startsAt,
        endsAt: context.endsAt,
        version: { increment: 1 },
        ...(context.connected
          ? {
              calendarEventId: context.googleEventId,
              calendarSyncStatus: CalendarSyncStatus.SYNCED,
              calendarSyncVersion: context.nextCalendarVersion!,
              calendarSyncedVersion: context.nextCalendarVersion!,
              calendarLastSyncedAt: new Date(),
              calendarLastCheckedAt: new Date(),
            }
          : {}),
      },
    });
    if (changed.count !== 1) {
      throw new ConflictException('A consulta mudou durante a atualização.');
    }
    return tx.event.findUniqueOrThrow({
      where: { id: event.id },
      include: eventInclude,
    });
  }

  private async compensateCreate(
    event: Pick<CalendarEventRecord, 'tenantId' | 'professionalId'>,
    googleEventId: string,
  ): Promise<boolean> {
    try {
      await this.calendar.deleteGoogleEvent(
        event.tenantId,
        googleEventId,
        event.professionalId ?? undefined,
      );
      return !(await this.safeGetGoogleEvent(event, googleEventId));
    } catch {
      return false;
    }
  }

  private async compensateUpdate(
    event: CalendarEventRecord,
    googleEventId: string,
  ): Promise<boolean> {
    const endsAt = event.endsAt ?? defaultEnd(event.startsAt);
    try {
      await this.calendar.updateGoogleEvent(
        event.tenantId,
        googleEventId,
        {
          title: event.title,
          startsAt: event.startsAt.toISOString(),
          durationMins: Math.max(
            1,
            Math.round((endsAt.getTime() - event.startsAt.getTime()) / 60_000),
          ),
        },
        event.professionalId ?? undefined,
      );
      return this.remoteMatches(event, googleEventId, event.startsAt, endsAt);
    } catch {
      return false;
    }
  }

  private async remoteMatches(
    event: Pick<CalendarEventRecord, 'id' | 'tenantId' | 'professionalId'>,
    googleEventId: string,
    startsAt: Date,
    endsAt: Date,
    requireOwnership = false,
  ): Promise<boolean> {
    const remote = await this.safeGetGoogleEvent(event, googleEventId);
    return !!(
      remote &&
      (!requireOwnership || remote.platformEventId === event.id) &&
      new Date(remote.startsAt).getTime() === startsAt.getTime() &&
      new Date(remote.endsAt).getTime() === endsAt.getTime()
    );
  }

  private async safeGetGoogleEvent(
    event: Pick<CalendarEventRecord, 'tenantId' | 'professionalId'>,
    googleEventId: string,
  ) {
    try {
      return await this.calendar.getGoogleEvent(
        event.tenantId,
        googleEventId,
        event.professionalId ?? undefined,
      );
    } catch {
      return null;
    }
  }

  private async markProviderApplied(attemptId: string): Promise<void> {
    await this.prisma.calendarMutationAttempt.update({
      where: { id: attemptId },
      data: {
        status: CalendarMutationAttemptStatus.PROVIDER_APPLIED,
        lastErrorCode: null,
      },
    });
  }

  private async markFailed(
    attemptId: string,
    code: string,
    onlyIfPrepared = false,
  ): Promise<void> {
    await this.prisma.calendarMutationAttempt.updateMany({
      where: {
        id: attemptId,
        ...(onlyIfPrepared
          ? { status: CalendarMutationAttemptStatus.PREPARED }
          : {}),
      },
      data: {
        status: CalendarMutationAttemptStatus.FAILED,
        lastErrorCode: code,
        completedAt: new Date(),
      },
    });
  }

  private async markCompensationResult(
    attemptId: string,
    compensated: boolean,
    completedCode: string,
    pendingCode: string,
  ): Promise<void> {
    await this.prisma.calendarMutationAttempt.update({
      where: { id: attemptId },
      data: {
        status: compensated
          ? CalendarMutationAttemptStatus.FAILED
          : CalendarMutationAttemptStatus.COMPENSATION_PENDING,
        lastErrorCode: compensated ? completedCode : pendingCode,
        completedAt: compensated ? new Date() : null,
      },
    });
  }

  private assertCompensationNotPending(
    status: CalendarMutationAttemptStatus,
  ): void {
    if (status === CalendarMutationAttemptStatus.COMPENSATION_PENDING) {
      throw new ServiceUnavailableException({
        code: 'GOOGLE_CALENDAR_COMPENSATION_PENDING',
        message: 'A agenda está sendo recuperada antes de uma nova tentativa.',
      });
    }
  }

  private rethrowOrUnavailable(
    error: unknown,
    code: string,
    message: string,
  ): never {
    if (error instanceof HttpException) throw error;
    throw new ServiceUnavailableException({ code, message });
  }

  private async loadEvent(
    tenantId: string,
    id: string,
  ): Promise<CalendarEventRecord> {
    return this.prisma.event.findFirstOrThrow({
      where: { id, tenantId },
      include: eventInclude,
    });
  }
}

const eventInclude = {
  contact: { select: { id: true, name: true, phone: true } },
  professional: { select: { name: true } },
} as const;

function defaultEnd(startsAt: Date): Date {
  return new Date(startsAt.getTime() + 30 * 60_000);
}
