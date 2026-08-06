import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CalendarAuthorityService } from '../calendar/calendar-authority.service';
import { CalendarMutationService } from '../calendar/calendar-mutation.service';
import {
  ConversationLockLostError,
  IdempotencyKeyReusedError,
} from '../conversations/agent-state.errors';
import { Prisma } from '../generated/prisma/client';
import {
  CalendarSyncStatus,
  EventMutationOperation,
  EventRescheduleStatus,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { ConversationLockService } from '../redis/conversation-lock.service';
import {
  ReserveRescheduleDto,
  SettleRescheduleDto,
} from './dto/reschedule-event.dto';
import {
  EventVersionConflictError,
  RescheduleConflictError,
} from './event-reschedule.errors';
import { EventsService } from './events.service';

type MutationRecord = {
  operation: EventMutationOperation;
  requestHash: string;
  responseSnapshot: Prisma.JsonValue;
};

type RescheduleResponse = {
  id: string;
  status: EventRescheduleStatus;
  eventId: string;
  eventVersion: number;
  startsAt: string;
  endsAt: string | null;
  reservationId: string;
  reservationVersion: number;
  reservedUntil: string | null;
};

const BRT_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Point 13 transactional rescheduling.
 *
 * A replacement Event in `reserved` state owns the target slot while the
 * original appointment remains scheduled. Confirmation first applies and
 * verifies the authoritative Google mutation, then atomically cancels the
 * hold, moves the original Event with a version CAS, settles idempotency and
 * commits the durable provider attempt. A failed local commit restores Google
 * to the old time or preserves a compensation reference for the worker.
 */
@Injectable()
export class EventRescheduleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsService,
    private readonly calendarAuthority: CalendarAuthorityService,
    private readonly calendarMutations: CalendarMutationService,
    private readonly locks: ConversationLockService,
    private readonly config: ConfigService,
  ) {}

  async reserve(
    tenantId: string,
    eventId: string,
    dto: ReserveRescheduleDto,
  ): Promise<RescheduleResponse> {
    await this.assertLockIfProvided(
      tenantId,
      dto.conversationId,
      dto.lockToken,
    );
    const requestHash = this.hash(EventMutationOperation.RESCHEDULE_RESERVE, {
      eventId,
      conversationId: dto.conversationId,
      startsAt: new Date(dto.startsAt).toISOString(),
      expectedEventVersion: dto.expectedEventVersion,
    });
    const replay = await this.findReplay(
      tenantId,
      dto.idempotencyKey,
      EventMutationOperation.RESCHEDULE_RESERVE,
      requestHash,
    );
    if (replay) return replay;

    const original = await this.prisma.event.findFirst({
      where: { id: eventId, tenantId },
      select: {
        id: true,
        tenantId: true,
        contactId: true,
        caseId: true,
        professionalId: true,
        title: true,
        type: true,
        startsAt: true,
        endsAt: true,
        status: true,
        version: true,
        metadata: true,
      },
    });
    if (!original) throw new NotFoundException('Consulta não encontrada');
    await this.assertConversationContact(
      tenantId,
      dto.conversationId,
      original.contactId,
    );
    if (!original.contactId || !original.professionalId) {
      throw new BadRequestException(
        'A consulta precisa possuir paciente e profissional para ser reagendada.',
      );
    }
    if (original.status !== 'scheduled') {
      throw new RescheduleConflictError(
        'RESCHEDULE_EVENT_NOT_SCHEDULED',
        'Somente uma consulta agendada pode ser reagendada.',
      );
    }
    if (original.version !== dto.expectedEventVersion) {
      throw new EventVersionConflictError(
        dto.expectedEventVersion,
        original.version,
      );
    }

    const target = new Date(dto.startsAt);
    if (Number.isNaN(target.getTime())) {
      throw new BadRequestException('startsAt inválido');
    }
    if (target.getTime() === original.startsAt.getTime()) {
      throw new BadRequestException(
        'O novo horário precisa ser diferente do horário atual.',
      );
    }
    const durationMs = original.endsAt
      ? Math.max(
          60_000,
          original.endsAt.getTime() - original.startsAt.getTime(),
        )
      : null;
    const durationMins = durationMs
      ? Math.max(1, Math.round(durationMs / 60_000))
      : undefined;
    const targetIso = target.toISOString();
    const targetEnd = new Date(target.getTime() + (durationMs ?? 30 * 60_000));
    return this.calendarAuthority.withAuthority(
      {
        tenantId,
        professionalId: original.professionalId,
        startsAt: target,
      },
      async () => {
        const available = await this.events.getAvailableSlots(
          tenantId,
          this.brtDate(target),
          original.professionalId ?? undefined,
          durationMins,
        );
        if (
          !available.some(
            (slot) => new Date(slot).getTime() === target.getTime(),
          )
        ) {
          throw new RescheduleConflictError(
            'RESCHEDULE_SLOT_UNAVAILABLE',
            'O novo horário não está mais disponível.',
          );
        }
        await this.calendarAuthority.assertIntervalAvailable({
          tenantId,
          professionalId: original.professionalId ?? undefined,
          startsAt: target,
          endsAt: targetEnd,
        });

        const expiresAt = new Date(Date.now() + this.reservationTtlMs());
        try {
          return await this.prisma.$transaction(
            async (tx) => {
              await this.calendarAuthority.lockAndAssertLocalIntervalAvailable(
                tx,
                {
                  tenantId,
                  professionalId: original.professionalId ?? undefined,
                  startsAt: target,
                  endsAt: targetEnd,
                },
              );
              await tx.eventMutation.create({
                data: {
                  tenantId,
                  eventId,
                  idempotencyKey: dto.idempotencyKey,
                  operation: EventMutationOperation.RESCHEDULE_RESERVE,
                  requestHash,
                  responseSnapshot: {},
                },
              });

              const conversation = await tx.conversation.findFirst({
                where: {
                  id: dto.conversationId,
                  tenantId,
                  contactId: original.contactId,
                },
                select: { id: true },
              });
              if (!conversation)
                throw new NotFoundException('Consulta não encontrada');

              const current = await tx.event.findFirst({
                where: { id: eventId, tenantId },
                select: {
                  id: true,
                  status: true,
                  version: true,
                  startsAt: true,
                },
              });
              if (!current)
                throw new NotFoundException('Consulta não encontrada');
              if (current.version !== dto.expectedEventVersion) {
                throw new EventVersionConflictError(
                  dto.expectedEventVersion,
                  current.version,
                );
              }
              if (current.status !== 'scheduled') {
                throw new RescheduleConflictError(
                  'RESCHEDULE_EVENT_NOT_SCHEDULED',
                  'A consulta deixou de estar agendada.',
                );
              }

              const advanced = await tx.event.updateMany({
                where: {
                  id: eventId,
                  tenantId,
                  status: 'scheduled',
                  version: dto.expectedEventVersion,
                },
                data: { version: { increment: 1 } },
              });
              if (advanced.count !== 1) {
                const latest = await tx.event.findUnique({
                  where: { id: eventId },
                  select: { version: true },
                });
                throw new EventVersionConflictError(
                  dto.expectedEventVersion,
                  latest?.version ?? dto.expectedEventVersion,
                );
              }

              const reservation = await tx.event.create({
                data: {
                  tenantId,
                  contactId: original.contactId,
                  caseId: original.caseId,
                  professionalId: original.professionalId,
                  title: original.title,
                  type: original.type,
                  startsAt: target,
                  endsAt: targetEnd,
                  status: 'reserved',
                  reservedUntil: expiresAt,
                  metadata: {
                    purpose: 'reschedule_hold',
                    originalEventId: eventId,
                  },
                },
              });
              const attempt = await tx.eventReschedule.create({
                data: {
                  tenantId,
                  originalEventId: eventId,
                  reservationEventId: reservation.id,
                  originalEventVersion: dto.expectedEventVersion + 1,
                  reservationEventVersion: reservation.version,
                  newStartsAt: target,
                  newEndsAt: reservation.endsAt,
                  expiresAt,
                },
              });
              const response: RescheduleResponse = {
                id: attempt.id,
                status: attempt.status,
                eventId,
                eventVersion: dto.expectedEventVersion + 1,
                startsAt: targetIso,
                endsAt: reservation.endsAt?.toISOString() ?? null,
                reservationId: reservation.id,
                reservationVersion: reservation.version,
                reservedUntil: expiresAt.toISOString(),
              };
              await tx.eventMutation.update({
                where: {
                  tenantId_idempotencyKey: {
                    tenantId,
                    idempotencyKey: dto.idempotencyKey,
                  },
                },
                data: {
                  rescheduleId: attempt.id,
                  responseSnapshot: response,
                },
              });
              return response;
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          );
        } catch (error: unknown) {
          return this.replayOrTranslate(
            error,
            tenantId,
            dto.idempotencyKey,
            EventMutationOperation.RESCHEDULE_RESERVE,
            requestHash,
            'Este horário acabou de ser reservado por outro paciente.',
          );
        }
      },
    );
  }

  async confirm(
    tenantId: string,
    eventId: string,
    rescheduleId: string,
    dto: SettleRescheduleDto,
  ): Promise<RescheduleResponse> {
    await this.assertLockIfProvided(
      tenantId,
      dto.conversationId,
      dto.lockToken,
    );
    const requestHash = this.hash(EventMutationOperation.RESCHEDULE_CONFIRM, {
      eventId,
      rescheduleId,
      conversationId: dto.conversationId,
      expectedEventVersion: dto.expectedEventVersion,
      expectedReservationVersion: dto.expectedReservationVersion,
    });
    const replay = await this.findReplay(
      tenantId,
      dto.idempotencyKey,
      EventMutationOperation.RESCHEDULE_CONFIRM,
      requestHash,
    );
    if (replay) return replay;

    const preflight = await this.prisma.eventReschedule.findFirst({
      where: { id: rescheduleId, tenantId, originalEventId: eventId },
      include: {
        originalEvent: {
          include: {
            contact: { select: { id: true, name: true, phone: true } },
            professional: { select: { name: true } },
          },
        },
      },
    });
    if (!preflight) throw new NotFoundException('Reagendamento não encontrado');
    await this.assertConversationContact(
      tenantId,
      dto.conversationId,
      preflight.originalEvent.contactId,
    );
    if (preflight.status === EventRescheduleStatus.CONFIRMED) {
      return {
        id: rescheduleId,
        status: EventRescheduleStatus.CONFIRMED,
        eventId,
        eventVersion: preflight.originalEvent.version,
        startsAt: preflight.originalEvent.startsAt.toISOString(),
        endsAt: preflight.originalEvent.endsAt?.toISOString() ?? null,
        reservationId: preflight.reservationEventId,
        reservationVersion: preflight.reservationEventVersion,
        reservedUntil: null,
      };
    }
    if (preflight.status !== EventRescheduleStatus.PENDING) {
      throw new RescheduleConflictError(
        'RESCHEDULE_ALREADY_SETTLED',
        'Este reagendamento já foi finalizado.',
      );
    }
    if (preflight.expiresAt.getTime() <= Date.now()) {
      await this.expireOne(rescheduleId);
      throw new RescheduleConflictError(
        'RESCHEDULE_RESERVATION_EXPIRED',
        'A reserva do novo horário expirou. Consulte a disponibilidade novamente.',
      );
    }
    try {
      return await this.calendarMutations.updateScheduledWithCommit(
        preflight.originalEvent,
        {
          startsAt: preflight.newStartsAt,
          endsAt:
            preflight.newEndsAt ??
            new Date(preflight.newStartsAt.getTime() + 30 * 60_000),
          ignoreLocalEventIds: [preflight.reservationEventId],
          rescheduleId,
        },
        async (tx, calendarContext) => {
          await tx.eventMutation.create({
            data: {
              tenantId,
              eventId,
              rescheduleId,
              idempotencyKey: dto.idempotencyKey,
              operation: EventMutationOperation.RESCHEDULE_CONFIRM,
              requestHash,
              responseSnapshot: {},
            },
          });
          const attempt = await tx.eventReschedule.findFirst({
            where: { id: rescheduleId, tenantId, originalEventId: eventId },
            include: {
              originalEvent: {
                select: {
                  id: true,
                  contactId: true,
                  status: true,
                  version: true,
                  calendarEventId: true,
                  calendarSyncVersion: true,
                },
              },
              reservationEvent: {
                select: {
                  id: true,
                  status: true,
                  version: true,
                  reservedUntil: true,
                },
              },
            },
          });
          if (!attempt) {
            throw new NotFoundException('Reagendamento não encontrado');
          }
          if (attempt.status !== EventRescheduleStatus.PENDING) {
            throw new RescheduleConflictError(
              'RESCHEDULE_ALREADY_SETTLED',
              'Este reagendamento já foi finalizado.',
            );
          }
          const conversation = await tx.conversation.findFirst({
            where: {
              id: dto.conversationId,
              tenantId,
              contactId: attempt.originalEvent.contactId,
            },
            select: { id: true },
          });
          if (!conversation)
            throw new NotFoundException('Consulta não encontrada');
          if (attempt.originalEvent.version !== dto.expectedEventVersion) {
            throw new EventVersionConflictError(
              dto.expectedEventVersion,
              attempt.originalEvent.version,
            );
          }
          if (attempt.originalEvent.status !== 'scheduled') {
            throw new RescheduleConflictError(
              'RESCHEDULE_EVENT_NOT_SCHEDULED',
              'A consulta original deixou de estar agendada.',
            );
          }
          if (
            attempt.expiresAt.getTime() <= Date.now() ||
            !attempt.reservationEvent.reservedUntil ||
            attempt.reservationEvent.reservedUntil.getTime() <= Date.now()
          ) {
            throw new RescheduleConflictError(
              'RESCHEDULE_RESERVATION_EXPIRED',
              'A reserva do novo horário expirou.',
            );
          }
          if (
            attempt.reservationEvent.version !== dto.expectedReservationVersion
          ) {
            throw new EventVersionConflictError(
              dto.expectedReservationVersion,
              attempt.reservationEvent.version,
            );
          }

          // Free the replacement row inside this transaction before moving the
          // original into the same unique slot. Other transactions cannot see
          // that free slot until this transaction commits.
          const released = await tx.event.updateMany({
            where: {
              id: attempt.reservationEvent.id,
              tenantId,
              status: 'reserved',
              version: dto.expectedReservationVersion,
              reservedUntil: { gt: new Date() },
            },
            data: {
              status: 'cancelled',
              reservedUntil: null,
              version: { increment: 1 },
            },
          });
          if (released.count !== 1) {
            throw new RescheduleConflictError(
              'RESCHEDULE_RESERVATION_LOST',
              'A reserva do novo horário não está mais ativa.',
            );
          }

          const moved = await tx.event.updateMany({
            where: {
              id: eventId,
              tenantId,
              status: 'scheduled',
              version: dto.expectedEventVersion,
            },
            data: {
              startsAt: calendarContext.startsAt,
              endsAt: calendarContext.endsAt,
              version: { increment: 1 },
              ...(calendarContext.connected
                ? {
                    calendarEventId: calendarContext.googleEventId,
                    calendarSyncStatus: CalendarSyncStatus.SYNCED,
                    calendarSyncVersion: calendarContext.nextCalendarVersion!,
                    calendarSyncedVersion: calendarContext.nextCalendarVersion!,
                    calendarLastSyncedAt: new Date(),
                    calendarLastCheckedAt: new Date(),
                  }
                : {}),
            },
          });
          if (moved.count !== 1) {
            const latest = await tx.event.findUnique({
              where: { id: eventId },
              select: { version: true },
            });
            throw new EventVersionConflictError(
              dto.expectedEventVersion,
              latest?.version ?? dto.expectedEventVersion,
            );
          }
          const updatedEvent = await tx.event.findUniqueOrThrow({
            where: { id: eventId },
            select: {
              version: true,
              startsAt: true,
              endsAt: true,
            },
          });
          await tx.eventReschedule.update({
            where: { id: rescheduleId },
            data: {
              status: EventRescheduleStatus.CONFIRMED,
              completedAt: new Date(),
              originalEventVersion: updatedEvent.version,
              reservationEventVersion: dto.expectedReservationVersion + 1,
            },
          });
          const response: RescheduleResponse = {
            id: rescheduleId,
            status: EventRescheduleStatus.CONFIRMED,
            eventId,
            eventVersion: updatedEvent.version,
            startsAt: updatedEvent.startsAt.toISOString(),
            endsAt: updatedEvent.endsAt?.toISOString() ?? null,
            reservationId: attempt.reservationEvent.id,
            reservationVersion: dto.expectedReservationVersion + 1,
            reservedUntil: null,
          };
          await tx.eventMutation.update({
            where: {
              tenantId_idempotencyKey: {
                tenantId,
                idempotencyKey: dto.idempotencyKey,
              },
            },
            data: {
              responseSnapshot: response,
            },
          });
          return response;
        },
        {
          findReplay: () =>
            this.findReplay(
              tenantId,
              dto.idempotencyKey,
              EventMutationOperation.RESCHEDULE_CONFIRM,
              requestHash,
            ),
        },
      );
    } catch (error: unknown) {
      return this.replayOrTranslate(
        error,
        tenantId,
        dto.idempotencyKey,
        EventMutationOperation.RESCHEDULE_CONFIRM,
        requestHash,
        'O novo horário não está mais disponível.',
      );
    }
  }

  async release(
    tenantId: string,
    eventId: string,
    rescheduleId: string,
    dto: SettleRescheduleDto,
  ): Promise<RescheduleResponse> {
    await this.assertLockIfProvided(
      tenantId,
      dto.conversationId,
      dto.lockToken,
    );
    const requestHash = this.hash(EventMutationOperation.RESCHEDULE_RELEASE, {
      eventId,
      rescheduleId,
      conversationId: dto.conversationId,
      expectedEventVersion: dto.expectedEventVersion,
      expectedReservationVersion: dto.expectedReservationVersion,
    });
    const replay = await this.findReplay(
      tenantId,
      dto.idempotencyKey,
      EventMutationOperation.RESCHEDULE_RELEASE,
      requestHash,
    );
    if (replay) return replay;

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.eventMutation.create({
            data: {
              tenantId,
              eventId,
              rescheduleId,
              idempotencyKey: dto.idempotencyKey,
              operation: EventMutationOperation.RESCHEDULE_RELEASE,
              requestHash,
              responseSnapshot: {},
            },
          });
          const attempt = await tx.eventReschedule.findFirst({
            where: { id: rescheduleId, tenantId, originalEventId: eventId },
            include: {
              originalEvent: {
                select: {
                  id: true,
                  contactId: true,
                  version: true,
                  startsAt: true,
                  endsAt: true,
                },
              },
              reservationEvent: {
                select: {
                  id: true,
                  status: true,
                  version: true,
                  startsAt: true,
                  endsAt: true,
                },
              },
            },
          });
          if (!attempt) {
            throw new NotFoundException('Reagendamento não encontrado');
          }
          if (attempt.status !== EventRescheduleStatus.PENDING) {
            throw new RescheduleConflictError(
              'RESCHEDULE_ALREADY_SETTLED',
              'Este reagendamento já foi finalizado.',
            );
          }
          const conversation = await tx.conversation.findFirst({
            where: {
              id: dto.conversationId,
              tenantId,
              contactId: attempt.originalEvent.contactId,
            },
            select: { id: true },
          });
          if (!conversation)
            throw new NotFoundException('Consulta não encontrada');
          if (
            attempt.reservationEvent.version !== dto.expectedReservationVersion
          ) {
            throw new EventVersionConflictError(
              dto.expectedReservationVersion,
              attempt.reservationEvent.version,
            );
          }
          const released = await tx.event.updateMany({
            where: {
              id: attempt.reservationEvent.id,
              tenantId,
              status: 'reserved',
              version: dto.expectedReservationVersion,
            },
            data: {
              status: 'cancelled',
              reservedUntil: null,
              version: { increment: 1 },
            },
          });
          if (released.count !== 1) {
            throw new RescheduleConflictError(
              'RESCHEDULE_RESERVATION_LOST',
              'A reserva do novo horário não está mais ativa.',
            );
          }
          await tx.eventReschedule.update({
            where: { id: rescheduleId },
            data: {
              status: EventRescheduleStatus.DECLINED,
              completedAt: new Date(),
              reservationEventVersion: dto.expectedReservationVersion + 1,
            },
          });
          const response: RescheduleResponse = {
            id: rescheduleId,
            status: EventRescheduleStatus.DECLINED,
            eventId,
            eventVersion: attempt.originalEvent.version,
            startsAt: attempt.originalEvent.startsAt.toISOString(),
            endsAt: attempt.originalEvent.endsAt?.toISOString() ?? null,
            reservationId: attempt.reservationEvent.id,
            reservationVersion: dto.expectedReservationVersion + 1,
            reservedUntil: null,
          };
          await tx.eventMutation.update({
            where: {
              tenantId_idempotencyKey: {
                tenantId,
                idempotencyKey: dto.idempotencyKey,
              },
            },
            data: {
              responseSnapshot: response,
            },
          });
          return response;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (error: unknown) {
      return this.replayOrTranslate(
        error,
        tenantId,
        dto.idempotencyKey,
        EventMutationOperation.RESCHEDULE_RELEASE,
        requestHash,
        'Não foi possível liberar o novo horário.',
      );
    }
  }

  /**
   * Worker-safe expiry. The attempt row is locked first; concurrent worker
   * replicas therefore settle it once. Failure rolls the whole transaction
   * back, preserving both the active reservation and its durable reference.
   */
  async expireDue(limit = 50): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const due = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id
        FROM event_reschedules
        WHERE status = 'PENDING'::"EventRescheduleStatus"
          AND "expiresAt" <= NOW()
        ORDER BY "expiresAt" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${Math.max(1, Math.min(limit, 200))}
      `);
      for (const row of due) {
        const attempt = await tx.eventReschedule.findUniqueOrThrow({
          where: { id: row.id },
          select: {
            reservationEventId: true,
            reservationEvent: {
              select: { status: true },
            },
          },
        });
        if (attempt.reservationEvent.status === 'reserved') {
          const released = await tx.event.updateMany({
            where: {
              id: attempt.reservationEventId,
              status: 'reserved',
            },
            data: {
              status: 'cancelled',
              reservedUntil: null,
              version: { increment: 1 },
            },
          });
          if (released.count !== 1) {
            throw new RescheduleConflictError(
              'RESCHEDULE_RESERVATION_LOST',
              'A reserva do novo horário não pôde ser liberada.',
            );
          }
        } else if (attempt.reservationEvent.status !== 'cancelled') {
          throw new RescheduleConflictError(
            'RESCHEDULE_RESERVATION_LOST',
            'A reserva do novo horário está em um estado incompatível.',
          );
        }
        await tx.eventReschedule.updateMany({
          where: {
            id: row.id,
            status: EventRescheduleStatus.PENDING,
          },
          data: {
            status: EventRescheduleStatus.EXPIRED,
            completedAt: new Date(),
          },
        });
      }
      return due.length;
    });
  }

  async expirePendingAttempt(
    tenantId: string,
    rescheduleId: string,
    reservationId: string,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const attempt = await tx.eventReschedule.findFirst({
        where: {
          id: rescheduleId,
          tenantId,
          reservationEventId: reservationId,
        },
        select: {
          status: true,
          expiresAt: true,
          reservationEvent: {
            select: { status: true },
          },
        },
      });
      if (!attempt) return false;
      if (attempt.status !== EventRescheduleStatus.PENDING) return true;
      if (attempt.expiresAt.getTime() > Date.now()) return false;

      if (attempt.reservationEvent.status === 'reserved') {
        const released = await tx.event.updateMany({
          where: {
            id: reservationId,
            tenantId,
            status: 'reserved',
          },
          data: {
            status: 'cancelled',
            reservedUntil: null,
            version: { increment: 1 },
          },
        });
        if (released.count !== 1) return false;
      } else if (attempt.reservationEvent.status !== 'cancelled') {
        return false;
      }
      const expired = await tx.eventReschedule.updateMany({
        where: {
          id: rescheduleId,
          tenantId,
          status: EventRescheduleStatus.PENDING,
        },
        data: {
          status: EventRescheduleStatus.EXPIRED,
          completedAt: new Date(),
        },
      });
      return expired.count === 1;
    });
  }

  private async expireOne(id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const attempt = await tx.eventReschedule.findFirst({
        where: {
          id,
          status: EventRescheduleStatus.PENDING,
          expiresAt: { lte: new Date() },
        },
        select: {
          reservationEventId: true,
          reservationEvent: {
            select: { status: true },
          },
        },
      });
      if (!attempt) return;
      if (attempt.reservationEvent.status === 'reserved') {
        const released = await tx.event.updateMany({
          where: { id: attempt.reservationEventId, status: 'reserved' },
          data: {
            status: 'cancelled',
            reservedUntil: null,
            version: { increment: 1 },
          },
        });
        if (released.count !== 1) {
          throw new RescheduleConflictError(
            'RESCHEDULE_RESERVATION_LOST',
            'A reserva do novo horário não pôde ser liberada.',
          );
        }
      } else if (attempt.reservationEvent.status !== 'cancelled') {
        throw new RescheduleConflictError(
          'RESCHEDULE_RESERVATION_LOST',
          'A reserva do novo horário está em um estado incompatível.',
        );
      }
      await tx.eventReschedule.updateMany({
        where: { id, status: EventRescheduleStatus.PENDING },
        data: {
          status: EventRescheduleStatus.EXPIRED,
          completedAt: new Date(),
        },
      });
    });
  }

  private async assertLockIfProvided(
    tenantId: string,
    conversationId: string,
    lockToken?: string,
  ): Promise<void> {
    if (!lockToken) return;
    if (!(await this.locks.isHeld(tenantId, conversationId, lockToken))) {
      throw new ConversationLockLostError();
    }
  }

  private async assertConversationContact(
    tenantId: string,
    conversationId: string,
    contactId: string | null,
  ): Promise<void> {
    if (!contactId) throw new NotFoundException('Consulta não encontrada');
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, tenantId, contactId },
      select: { id: true },
    });
    if (!conversation) throw new NotFoundException('Consulta não encontrada');
  }

  private async findReplay(
    tenantId: string,
    idempotencyKey: string,
    operation: EventMutationOperation,
    requestHash: string,
  ): Promise<RescheduleResponse | null> {
    const prior = await this.prisma.eventMutation.findUnique({
      where: {
        tenantId_idempotencyKey: { tenantId, idempotencyKey },
      },
      select: {
        operation: true,
        requestHash: true,
        responseSnapshot: true,
      },
    });
    return prior
      ? this.replay(prior, idempotencyKey, operation, requestHash)
      : null;
  }

  private replay(
    prior: MutationRecord,
    idempotencyKey: string,
    operation: EventMutationOperation,
    requestHash: string,
  ): RescheduleResponse {
    if (prior.operation !== operation || prior.requestHash !== requestHash) {
      throw new IdempotencyKeyReusedError(idempotencyKey);
    }
    return prior.responseSnapshot as unknown as RescheduleResponse;
  }

  private async replayOrTranslate(
    error: unknown,
    tenantId: string,
    idempotencyKey: string,
    operation: EventMutationOperation,
    requestHash: string,
    conflictMessage: string,
  ): Promise<RescheduleResponse> {
    if (this.isUniqueViolation(error)) {
      const prior = await this.findReplay(
        tenantId,
        idempotencyKey,
        operation,
        requestHash,
      );
      if (prior) return prior;
      throw new RescheduleConflictError(
        'RESCHEDULE_SLOT_UNAVAILABLE',
        conflictMessage,
      );
    }
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2034'
    ) {
      throw new RescheduleConflictError(
        'RESCHEDULE_CONCURRENT_MUTATION',
        'Outra alteração venceu a corrida. Releia a consulta antes de tentar novamente.',
      );
    }
    throw error;
  }

  private hash(operation: EventMutationOperation, payload: unknown): string {
    const canonical = (value: unknown): unknown => {
      if (value === null || typeof value !== 'object') return value ?? null;
      if (Array.isArray(value)) return value.map(canonical);
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) {
        const item: unknown = Reflect.get(value, key);
        if (item !== undefined) sorted[key] = canonical(item);
      }
      return sorted;
    };
    return createHash('sha256')
      .update(JSON.stringify({ operation, payload: canonical(payload) }))
      .digest('hex');
  }

  private brtDate(value: Date): string {
    const parts = BRT_DATE.formatToParts(value);
    const values = new Map(parts.map((part) => [part.type, part.value]));
    return `${values.get('year')}-${values.get('month')}-${values.get('day')}`;
  }

  private reservationTtlMs(): number {
    const configured = Number(
      this.config.get<string>('RESCHEDULE_RESERVATION_TTL_MS', '300000'),
    );
    return Number.isSafeInteger(configured) && configured >= 30_000
      ? configured
      : 300_000;
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }
}
