import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarService } from '../calendar/calendar.service';
import { CalendarAuthorityService } from '../calendar/calendar-authority.service';
import { CalendarMutationService } from '../calendar/calendar-mutation.service';
import { CalendarReconciliationService } from '../calendar-consistency/calendar-reconciliation.service';
import { GoogleCalendarSyncService } from '../calendar-consistency/google-calendar-sync.service';
import { calendarCommandKey } from '../calendar-consistency/calendar-consistency.helpers';
import { Prisma } from '../generated/prisma/client';
import {
  CalendarCommandOperation,
  CalendarSyncStatus,
} from '../generated/prisma/enums';
import { CreateEventDto } from './dto/create-event.dto';
import {
  alignsWithSlotGrid,
  DEFAULT_WORKING_HOURS,
  enumerateSlotsForDay,
  isValidWorkingHours,
  isWithinWorkingHours,
  WorkingHours,
} from './schedule.helpers';

const PAST_LEAD_MS = 5 * 60_000;
const RESERVATION_TTL_MS = 5 * 60_000;

interface ProfessionalSchedule {
  workingHours: WorkingHours;
  slotDurationMins: number;
}

@Injectable()
export class EventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calendarService: CalendarService,
    private readonly calendarAuthority: CalendarAuthorityService,
    private readonly calendarMutations: CalendarMutationService,
    private readonly reconciliation: CalendarReconciliationService,
    private readonly googleSync: GoogleCalendarSyncService,
  ) {}

  async findAll(
    tenantId: string,
    from?: string,
    to?: string,
    contactId?: string,
    professionalId?: string,
    reconcile = false,
  ) {
    let events = await this.prisma.event.findMany({
      where: {
        tenantId,
        ...(from && { startsAt: { gte: new Date(from) } }),
        ...(to && { startsAt: { lte: new Date(to) } }),
        ...(contactId && { contactId }),
        ...(professionalId && { professionalId }),
      },
      include: {
        contact: { select: { id: true, name: true, phone: true } },
        professional: { select: { name: true } },
        calendarPatientNotices: {
          orderBy: { occurredAt: 'desc' },
          take: 3,
          select: {
            type: true,
            previousStartsAt: true,
            newStartsAt: true,
            reasonCode: true,
            occurredAt: true,
          },
        },
      },
      orderBy: { startsAt: 'asc' },
    });
    const loadExternalEvents = () =>
      contactId
        ? Promise.resolve([])
        : this.prisma.googleCalendarRemoteEvent.findMany({
            where: {
              tenantId,
              source: 'EXTERNAL',
              deletedAt: null,
              status: { not: 'cancelled' },
              ...(professionalId && { professionalId }),
              ...(from && { endsAt: { gt: new Date(from) } }),
              ...(to && { startsAt: { lt: new Date(to) } }),
            },
            include: {
              professional: { select: { name: true } },
            },
            orderBy: { startsAt: 'asc' },
          });
    let externalEvents = await loadExternalEvents();

    if (reconcile) {
      const owners = new Set(
        events.map((event) => event.professionalId ?? 'tenant-default'),
      );
      if (!contactId) {
        await this.calendarService.discoverConfiguredConnections();
        const connections = await this.prisma.googleCalendarConnection.findMany(
          {
            where: {
              tenantId,
              status: { notIn: ['DISCONNECTED', 'REQUIRES_RECONNECT'] },
              ...(professionalId ? { professionalId } : {}),
            },
            select: { professionalId: true },
          },
        );
        for (const connection of connections) {
          owners.add(connection.professionalId ?? 'tenant-default');
        }
      } else if (professionalId) {
        owners.add(professionalId);
      }
      for (const owner of owners) {
        const ownerId = owner === 'tenant-default' ? undefined : owner;
        if (
          await this.calendarService.shouldMirrorToGoogle(tenantId, ownerId)
        ) {
          try {
            await this.googleSync.syncOwnerNow(tenantId, ownerId);
          } catch {
            throw new ServiceUnavailableException({
              code: 'GOOGLE_CALENDAR_SYNC_UNAVAILABLE',
              message:
                'Não foi possível atualizar a agenda do Google neste momento.',
            });
          }
        }
      }
      if (events.length > 0) {
        await this.reconciliation.reconcileTenantEvents(
          tenantId,
          events.map((event) => event.id),
        );
        const refreshed = await this.prisma.event.findMany({
          where: {
            tenantId,
            id: { in: events.map((event) => event.id) },
          },
          include: {
            contact: { select: { id: true, name: true, phone: true } },
            professional: { select: { name: true } },
            calendarPatientNotices: {
              orderBy: { occurredAt: 'desc' },
              take: 3,
              select: {
                type: true,
                previousStartsAt: true,
                newStartsAt: true,
                reasonCode: true,
                occurredAt: true,
              },
            },
          },
        });
        const byId = new Map(refreshed.map((event) => [event.id, event]));
        events = events.map((event) => byId.get(event.id) ?? event);
      }
      externalEvents = await loadExternalEvents();
    }
    return [
      ...events.map((event) => this.toResponse(event)),
      ...externalEvents.map((event) => ({
        id: `google:${event.id}`,
        title: event.displayTitle,
        type: 'google_busy',
        startsAt: event.startsAt.toISOString(),
        endsAt: event.endsAt.toISOString(),
        status: 'scheduled',
        version: 1,
        contactId: null,
        contactName: null,
        contactPhone: null,
        professionalId: event.professionalId,
        professionalName: event.professional?.name ?? null,
        notes: null,
        googleEventId: event.googleEventId,
        googleLink: null,
        calendarSyncStatus: CalendarSyncStatus.SYNCED,
        calendarSyncVersion: 1,
        calendarSyncedVersion: 1,
        source: 'google_external',
        readOnly: true,
        blocking: event.blocking,
        privateEvent: event.privateEvent,
        allDay: event.allDay,
      })),
    ].sort((left, right) => left.startsAt.localeCompare(right.startsAt));
  }

  async findOne(tenantId: string, id: string) {
    const ev = await this.prisma.event.findFirst({
      where: { id, tenantId },
      include: {
        contact: { select: { id: true, name: true, phone: true } },
        professional: { select: { name: true } },
      },
    });
    if (!ev) throw new NotFoundException('Evento não encontrado');
    return this.toResponse(ev);
  }

  async create(tenantId: string, dto: CreateEventDto) {
    const startsAt = new Date(dto.startsAt);
    if (Number.isNaN(startsAt.getTime())) {
      throw new BadRequestException('startsAt inválido');
    }

    // 1. Reject past times (with 5-minute lead so we don't allow "in 30 seconds").
    if (startsAt.getTime() < Date.now() + PAST_LEAD_MS) {
      throw new BadRequestException(
        'Não é permitido agendar para um horário no passado.',
      );
    }

    // 2. Enforce per-professional working hours + slot-grid alignment.
    let slotDurationMins = 30;
    if (dto.professionalId) {
      const sched = await this.loadProfessionalSchedule(
        tenantId,
        dto.professionalId,
      );
      slotDurationMins = sched.slotDurationMins;
      if (
        !isWithinWorkingHours(
          sched.workingHours,
          startsAt,
          sched.slotDurationMins,
        )
      ) {
        throw new BadRequestException(
          'Horário fora do expediente do profissional. Verifique os dias e horários atendidos.',
        );
      }
      if (
        !alignsWithSlotGrid(
          sched.workingHours,
          startsAt,
          sched.slotDurationMins,
        )
      ) {
        throw new BadRequestException(
          `Horário não bate com a grade de ${sched.slotDurationMins} min do profissional.`,
        );
      }
      await this.expireStaleReservations(
        tenantId,
        dto.professionalId,
        startsAt,
      );
    }

    const mirrorRequired = await this.calendarService.shouldMirrorToGoogle(
      tenantId,
      dto.professionalId,
    );
    if (mirrorRequired) {
      const reservation = await this.reserve(tenantId, dto);
      return this.confirmReservation(tenantId, reservation.id);
    }

    // 3. Create — relies on the partial unique index (tenant, professional, startsAt)
    //    to catch concurrent double-bookings. P2002 → friendly 409.
    let ev;
    try {
      const createEvent = async (tx: Prisma.TransactionClient) =>
        tx.event.create({
          data: {
            tenantId,
            title: dto.title,
            type: dto.type ?? 'consulta',
            startsAt,
            endsAt: dto.endsAt
              ? new Date(dto.endsAt)
              : new Date(startsAt.getTime() + slotDurationMins * 60_000),
            contactId: dto.contactId,
            caseId: dto.caseId,
            professionalId: dto.professionalId,
            status: 'scheduled',
            metadata: dto.notes ? { notes: dto.notes } : {},
            ...(mirrorRequired
              ? {
                  calendarSyncStatus: CalendarSyncStatus.PENDING,
                  calendarSyncVersion: 1,
                }
              : {}),
          },
          include: {
            contact: { select: { id: true, name: true, phone: true } },
            professional: { select: { name: true } },
          },
        });

      if (mirrorRequired) {
        ev = await this.prisma.$transaction(async (tx) => {
          const created = await createEvent(tx);
          await this.enqueueCalendarCommand(
            tx,
            tenantId,
            created.id,
            1,
            CalendarCommandOperation.CREATE,
          );
          return created;
        });
      } else {
        ev = await this.prisma.event.create({
          data: {
            tenantId,
            title: dto.title,
            type: dto.type ?? 'consulta',
            startsAt,
            endsAt: dto.endsAt
              ? new Date(dto.endsAt)
              : new Date(startsAt.getTime() + slotDurationMins * 60_000),
            contactId: dto.contactId,
            caseId: dto.caseId,
            professionalId: dto.professionalId,
            status: 'scheduled',
            metadata: dto.notes ? { notes: dto.notes } : {},
          },
          include: {
            contact: { select: { id: true, name: true, phone: true } },
            professional: { select: { name: true } },
          },
        });
      }
    } catch (err: unknown) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException(
          'Este horário acabou de ser reservado por outro paciente.',
        );
      }
      throw err;
    }

    return this.toResponse(ev);
  }

  /**
   * Create a short-lived reservation (status='reserved' + reservedUntil=now+TTL).
   * Same validations as create(); same unique index blocks concurrent reservations.
   * NOT mirrored to Google Calendar — only confirmed events sync.
   */
  async reserve(tenantId: string, dto: CreateEventDto) {
    const startsAt = new Date(dto.startsAt);
    if (Number.isNaN(startsAt.getTime())) {
      throw new BadRequestException('startsAt inválido');
    }
    if (startsAt.getTime() < Date.now() + PAST_LEAD_MS) {
      throw new BadRequestException(
        'Não é permitido reservar um horário no passado.',
      );
    }
    let slotDurationMins = 30;
    if (dto.professionalId) {
      const sched = await this.loadProfessionalSchedule(
        tenantId,
        dto.professionalId,
      );
      slotDurationMins = sched.slotDurationMins;
      if (
        !isWithinWorkingHours(
          sched.workingHours,
          startsAt,
          sched.slotDurationMins,
        )
      ) {
        throw new BadRequestException(
          'Horário fora do expediente do profissional. Verifique os dias e horários atendidos.',
        );
      }
      if (
        !alignsWithSlotGrid(
          sched.workingHours,
          startsAt,
          sched.slotDurationMins,
        )
      ) {
        throw new BadRequestException(
          `Horário não bate com a grade de ${sched.slotDurationMins} min do profissional.`,
        );
      }
      await this.expireStaleReservations(
        tenantId,
        dto.professionalId,
        startsAt,
      );
    }

    const reservedUntil = new Date(Date.now() + RESERVATION_TTL_MS);
    const endsAt = dto.endsAt
      ? new Date(dto.endsAt)
      : new Date(startsAt.getTime() + slotDurationMins * 60_000);
    if (
      Number.isNaN(endsAt.getTime()) ||
      endsAt.getTime() <= startsAt.getTime()
    ) {
      throw new BadRequestException('endsAt deve ser posterior a startsAt');
    }

    return this.calendarAuthority.withAuthority(
      { tenantId, professionalId: dto.professionalId, startsAt },
      async () => {
        await this.calendarAuthority.assertIntervalAvailable({
          tenantId,
          professionalId: dto.professionalId,
          startsAt,
          endsAt,
        });
        try {
          const ev = await this.prisma.$transaction(
            async (tx) => {
              await this.calendarAuthority.lockAndAssertLocalIntervalAvailable(
                tx,
                {
                  tenantId,
                  professionalId: dto.professionalId,
                  startsAt,
                  endsAt,
                },
              );
              return tx.event.create({
                data: {
                  tenantId,
                  title: dto.title,
                  type: dto.type ?? 'consulta',
                  startsAt,
                  endsAt,
                  contactId: dto.contactId,
                  caseId: dto.caseId,
                  professionalId: dto.professionalId,
                  status: 'reserved',
                  reservedUntil,
                  metadata: dto.notes ? { notes: dto.notes } : {},
                },
                include: {
                  contact: { select: { id: true, name: true, phone: true } },
                  professional: { select: { name: true } },
                },
              });
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          );
          return {
            ...this.toResponse(ev),
            reservedUntil: reservedUntil.toISOString(),
          };
        } catch (err: unknown) {
          if (this.isUniqueViolation(err) || this.isSerializationFailure(err)) {
            throw new ConflictException(
              'Este horário acabou de ser reservado por outro paciente.',
            );
          }
          throw err;
        }
      },
    );
  }

  /**
   * Convert a reservation into a confirmed event. Validates the reservation
   * still belongs to this tenant, is in 'reserved' state, and hasn't expired.
   * The scheduled transition and durable Calendar command commit atomically.
   */
  async confirmReservation(tenantId: string, id: string) {
    const ev = await this.prisma.event.findFirst({
      where: { id, tenantId },
      include: {
        contact: { select: { id: true, name: true, phone: true } },
        professional: { select: { name: true } },
        reservationReschedule: { select: { id: true } },
      },
    });
    if (!ev) throw new NotFoundException('Reserva não encontrada');
    this.assertNotRescheduleReservation(ev.reservationReschedule);
    if (ev.status === 'scheduled') {
      const verified = await this.calendarMutations.verifyScheduled(ev);
      return this.toResponse(verified);
    }
    if (ev.status !== 'reserved')
      throw new BadRequestException(
        `Reserva está em estado '${ev.status}', não pode confirmar.`,
      );
    if (!ev.reservedUntil || ev.reservedUntil.getTime() < Date.now()) {
      throw new ConflictException(
        'A reserva expirou. Por favor, escolha o horário novamente.',
      );
    }

    const updated = await this.calendarMutations.confirmReservation(ev);
    return this.toResponse(updated);
  }

  /**
   * Release a reservation (patient declined). Idempotent: no-op for already-cancelled.
   */
  async releaseReservation(tenantId: string, id: string) {
    const ev = await this.prisma.event.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        status: true,
        version: true,
        reservationReschedule: { select: { id: true } },
      },
    });
    if (!ev) throw new NotFoundException('Reserva não encontrada');
    this.assertNotRescheduleReservation(ev.reservationReschedule);
    if (ev.status === 'cancelled') return { id, status: 'cancelled' };
    if (ev.status !== 'reserved') {
      throw new BadRequestException(
        `Não é possível liberar evento em estado '${ev.status}'.`,
      );
    }
    try {
      await this.prisma.event.update({
        where: {
          id,
          tenantId,
          status: 'reserved',
          version: ev.version,
        },
        data: {
          status: 'cancelled',
          reservedUntil: null,
          version: { increment: 1 },
        },
      });
    } catch (error: unknown) {
      if (this.isRecordNotFound(error)) {
        throw new ConflictException('A reserva já foi alterada.');
      }
      throw error;
    }
    return { id, status: 'cancelled' };
  }

  private async expireStaleReservations(
    tenantId: string,
    professionalId: string,
    startsAt: Date,
  ) {
    await this.prisma.event.updateMany({
      where: {
        tenantId,
        professionalId,
        startsAt,
        status: 'reserved',
        reservedUntil: { lt: new Date() },
      },
      data: { status: 'cancelled', version: { increment: 1 } },
    });
  }

  private async enqueueCalendarCommand(
    tx: Prisma.TransactionClient,
    tenantId: string,
    eventId: string,
    version: number,
    operation: CalendarCommandOperation,
  ): Promise<void> {
    await tx.calendarOutboxCommand.create({
      data: {
        tenantId,
        eventId,
        operation,
        aggregateVersion: version,
        idempotencyKey: calendarCommandKey(eventId, version, operation),
      },
    });
  }

  async update(
    tenantId: string,
    id: string,
    patch: {
      status?: string;
      title?: string;
      startsAt?: string;
      endsAt?: string;
    },
  ) {
    const current = await this.prisma.event.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        professionalId: true,
        status: true,
        calendarEventId: true,
        calendarSyncVersion: true,
        version: true,
        reservationReschedule: { select: { id: true } },
      },
    });
    if (!current) throw new NotFoundException('Evento não encontrado');
    this.assertNotRescheduleReservation(current.reservationReschedule);
    const pendingReschedule = await this.prisma.eventReschedule.findFirst({
      where: {
        tenantId,
        originalEventId: id,
        status: 'PENDING',
      },
      select: { id: true },
    });
    if (pendingReschedule) {
      throw new ConflictException(
        'Existe um reagendamento pendente para esta consulta.',
      );
    }

    if (patch.startsAt) {
      const newStart = new Date(patch.startsAt);
      if (Number.isNaN(newStart.getTime()))
        throw new BadRequestException('startsAt inválido');
      if (newStart.getTime() < Date.now() + PAST_LEAD_MS) {
        throw new BadRequestException(
          'Não é permitido reagendar para um horário no passado.',
        );
      }
      if (current.professionalId) {
        const sched = await this.loadProfessionalSchedule(
          tenantId,
          current.professionalId,
        );
        if (
          !isWithinWorkingHours(
            sched.workingHours,
            newStart,
            sched.slotDurationMins,
          )
        ) {
          throw new BadRequestException(
            'Horário fora do expediente do profissional. Verifique os dias e horários atendidos.',
          );
        }
        if (
          !alignsWithSlotGrid(
            sched.workingHours,
            newStart,
            sched.slotDurationMins,
          )
        ) {
          throw new BadRequestException(
            `Horário não bate com a grade de ${sched.slotDurationMins} min do profissional.`,
          );
        }
        const conflict = await this.prisma.event.findFirst({
          where: {
            tenantId,
            professionalId: current.professionalId,
            startsAt: newStart,
            status: { notIn: ['cancelled'] },
            NOT: { id },
          },
        });
        if (conflict) throw new ConflictException('Horário já está ocupado');
      }
    }

    const mirrorRequired =
      current.calendarEventId !== null ||
      current.calendarSyncVersion > 0 ||
      (await this.calendarService.shouldMirrorToGoogle(
        tenantId,
        current.professionalId ?? undefined,
      ));
    if (
      mirrorRequired &&
      (patch.status === 'cancelled' ||
        patch.title !== undefined ||
        patch.startsAt !== undefined ||
        patch.endsAt !== undefined)
    ) {
      const authoritative = await this.prisma.event.findFirstOrThrow({
        where: { id, tenantId },
        include: {
          contact: { select: { id: true, name: true, phone: true } },
          professional: { select: { name: true } },
        },
      });
      const result =
        patch.status === 'cancelled'
          ? await this.calendarMutations.cancelScheduled(authoritative)
          : await this.calendarMutations.updateScheduled(authoritative, {
              title: patch.title,
              startsAt: patch.startsAt ? new Date(patch.startsAt) : undefined,
              endsAt: patch.endsAt ? new Date(patch.endsAt) : undefined,
            });
      return this.toResponse(result);
    }
    const operation =
      patch.status === 'cancelled'
        ? CalendarCommandOperation.DELETE
        : current.calendarEventId === null && current.calendarSyncVersion === 0
          ? CalendarCommandOperation.CREATE
          : CalendarCommandOperation.UPDATE;
    const mutation = {
      ...(patch.status && { status: patch.status }),
      ...(patch.title && { title: patch.title }),
      ...(patch.startsAt && { startsAt: new Date(patch.startsAt) }),
      ...(patch.endsAt && { endsAt: new Date(patch.endsAt) }),
      version: { increment: 1 },
      ...(mirrorRequired
        ? {
            calendarSyncStatus: CalendarSyncStatus.PENDING,
            calendarSyncVersion: { increment: 1 },
          }
        : {}),
    };

    let ev;
    try {
      ev = mirrorRequired
        ? await this.prisma.$transaction(async (tx) => {
            const updated = await tx.event.update({
              where: { id, tenantId, version: current.version },
              data: mutation,
              include: {
                contact: { select: { id: true, name: true, phone: true } },
                professional: { select: { name: true } },
              },
            });
            await this.enqueueCalendarCommand(
              tx,
              tenantId,
              id,
              updated.calendarSyncVersion,
              operation,
            );
            return updated;
          })
        : await this.prisma.event.update({
            where: { id, tenantId, version: current.version },
            data: mutation,
            include: {
              contact: { select: { id: true, name: true, phone: true } },
              professional: { select: { name: true } },
            },
          });
    } catch (err: unknown) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException(
          'Este horário acabou de ser reservado por outro paciente.',
        );
      }
      throw err;
    }
    return this.toResponse(ev);
  }

  async remove(tenantId: string, id: string) {
    const ev = await this.prisma.event.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        professionalId: true,
        status: true,
        calendarEventId: true,
        calendarSyncVersion: true,
        version: true,
        reservationReschedule: { select: { id: true } },
      },
    });
    if (!ev) throw new NotFoundException('Evento não encontrado');
    this.assertNotRescheduleReservation(ev.reservationReschedule);
    // DELETE is a domain transition, not a command to enqueue forever.
    // Replays (including fixture cleanup and client retries) must not advance
    // the mirror generation after the Event is already cancelled.
    if (ev.status === 'cancelled') return { id };
    const pendingReschedule = await this.prisma.eventReschedule.findFirst({
      where: {
        tenantId,
        originalEventId: id,
        status: 'PENDING',
      },
      select: { id: true },
    });
    if (pendingReschedule) {
      throw new ConflictException(
        'Libere o novo horário antes de cancelar esta consulta.',
      );
    }

    const mirrorRequired =
      ev.calendarEventId !== null ||
      ev.calendarSyncVersion > 0 ||
      (await this.calendarService.shouldMirrorToGoogle(
        tenantId,
        ev.professionalId ?? undefined,
      ));
    if (mirrorRequired) {
      const authoritative = await this.prisma.event.findFirstOrThrow({
        where: { id, tenantId },
        include: {
          contact: { select: { id: true, name: true, phone: true } },
          professional: { select: { name: true } },
        },
      });
      await this.calendarMutations.cancelScheduled(authoritative);
    } else {
      await this.prisma.event.update({
        where: { id, tenantId, version: ev.version },
        data: { status: 'cancelled', version: { increment: 1 } },
      });
    }

    return { id };
  }

  async getAvailableSlots(
    tenantId: string,
    date: string,
    professionalId?: string,
    durationMinsOverride?: number,
  ): Promise<string[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
      throw new BadRequestException('date deve ser YYYY-MM-DD');

    // This single policy decision is deliberately fail-closed: an owner that
    // was configured for Google but lost its credentials must not silently
    // fall back to PostgreSQL-only availability.
    const googleAuthoritative = await this.calendarService.shouldMirrorToGoogle(
      tenantId,
      professionalId,
    );

    // Resolve schedule (defaults if no professional or unconfigured professional).
    let workingHours: WorkingHours = DEFAULT_WORKING_HOURS;
    let durationMins = durationMinsOverride ?? 30;
    if (professionalId) {
      const sched = await this.loadProfessionalSchedule(
        tenantId,
        professionalId,
      );
      workingHours = sched.workingHours;
      durationMins = durationMinsOverride ?? sched.slotDurationMins;
    }

    const candidate = enumerateSlotsForDay(workingHours, date, durationMins);
    if (candidate.length === 0) return [];

    // Past-time cutoff (5-minute lead).
    const nowWithLead = Date.now() + PAST_LEAD_MS;
    const future = candidate.filter((iso) => Date.parse(iso) >= nowWithLead);
    if (future.length === 0) return [];

    // Day bounds (BRT calendar day → UTC instants) for the DB lookup.
    const dayStartUtc = new Date(`${date}T00:00:00${'-03:00'}`);
    const dayEndUtc = new Date(dayStartUtc.getTime() + 24 * 60 * 60_000);

    const booked = await this.prisma.event.findMany({
      where: {
        tenantId,
        ...(professionalId && { professionalId }),
        status: { notIn: ['cancelled'] },
        startsAt: { lt: dayEndUtc },
        OR: [
          { endsAt: { gt: dayStartUtc } },
          { endsAt: null, startsAt: { gte: dayStartUtc } },
        ],
      },
      select: {
        id: true,
        startsAt: true,
        endsAt: true,
        status: true,
        reservedUntil: true,
        metadata: true,
      },
    });
    const nowMs = Date.now();
    const isActiveReservation = (e: {
      status: string;
      reservedUntil: Date | null;
    }) =>
      e.status === 'reserved' &&
      e.reservedUntil != null &&
      e.reservedUntil.getTime() > nowMs;
    const activeBooked = booked.filter(
      (event) => event.status !== 'reserved' || isActiveReservation(event),
    );
    const isDbBusy = (iso: string) => {
      const slotStart = Date.parse(iso);
      const slotEnd = slotStart + durationMins * 60_000;
      return activeBooked.some((event) => {
        const eventEnd =
          event.endsAt?.getTime() ??
          event.startsAt.getTime() + durationMins * 60_000;
        return slotStart < eventEnd && slotEnd > event.startsAt.getTime();
      });
    };

    if (googleAuthoritative) {
      try {
        const gcalSlots = await this.calendarService.getAvailableSlotsFor(
          tenantId,
          date,
          durationMins,
          professionalId,
        );
        const gcalFreeSet = new Set(gcalSlots);
        // Google is the operational authority, while active local holds also
        // veto the interval until they expire.
        return future.filter((iso) => !isDbBusy(iso) && gcalFreeSet.has(iso));
      } catch {
        // Falling back to DB-only could advertise a time occupied solely in
        // Google while that provider is unavailable. Fail closed instead.
        throw new ServiceUnavailableException(
          'A agenda externa está temporariamente indisponível. Consulte os horários novamente em instantes.',
        );
      }
    }

    return future.filter((iso) => !isDbBusy(iso));
  }

  private async loadProfessionalSchedule(
    tenantId: string,
    professionalId: string,
  ): Promise<ProfessionalSchedule> {
    const prof = await this.prisma.professional.findFirst({
      where: { id: professionalId, tenantId },
      select: { workingHours: true, slotDurationMins: true },
    });
    if (!prof) throw new NotFoundException('Profissional não encontrado');
    const wh = isValidWorkingHours(prof.workingHours)
      ? (prof.workingHours as WorkingHours)
      : DEFAULT_WORKING_HOURS;
    return { workingHours: wh, slotDurationMins: prof.slotDurationMins ?? 30 };
  }

  private isUniqueViolation(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { code?: string };
    return e.code === 'P2002';
  }

  private isRecordNotFound(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const error = err as { code?: string };
    return error.code === 'P2025';
  }

  private isSerializationFailure(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    return (err as { code?: string }).code === 'P2034';
  }

  private assertNotRescheduleReservation(
    reservationReschedule: { id: string } | null | undefined,
  ): void {
    if (reservationReschedule) {
      throw new ConflictException(
        'Esta reserva pertence a um reagendamento e só pode ser finalizada pela transição correspondente.',
      );
    }
  }

  async addToWaitlist(
    tenantId: string,
    dto: {
      contactId: string;
      professionalId?: string;
      type?: string;
      notes?: string;
    },
  ) {
    return this.prisma.waitlist.create({
      data: {
        tenantId,
        contactId: dto.contactId,
        professionalId: dto.professionalId ?? null,
        type: dto.type ?? 'consulta',
        notes: dto.notes ?? null,
        status: 'waiting',
      },
    });
  }

  public toResponse(ev: {
    id: string;
    title: string;
    type: string | null;
    startsAt: Date;
    endsAt: Date | null;
    status: string;
    version?: number;
    metadata: unknown;
    calendarSyncStatus?: CalendarSyncStatus;
    calendarSyncVersion?: number;
    calendarSyncedVersion?: number;
    calendarEventId?: string | null;
    calendarEventLink?: string | null;
    professionalId?: string | null;
    contact: { id: string; name: string; phone: string | null } | null;
    professional: { name: string } | null;
    calendarPatientNotices?: Array<{
      type: string;
      previousStartsAt: Date | null;
      newStartsAt: Date | null;
      reasonCode: string;
      occurredAt: Date;
    }>;
  }) {
    const meta = (ev.metadata ?? {}) as Record<string, unknown>;
    return {
      id: ev.id,
      title: ev.title,
      type: ev.type ?? 'consulta',
      startsAt: ev.startsAt.toISOString(),
      endsAt: ev.endsAt?.toISOString() ?? null,
      status: ev.status,
      version: ev.version ?? 1,
      contactId: ev.contact?.id ?? null,
      contactName: ev.contact?.name ?? null,
      contactPhone: ev.contact?.phone ?? null,
      professionalId: ev.professionalId ?? null,
      professionalName: ev.professional?.name ?? null,
      notes: (meta.notes as string) ?? null,
      googleEventId:
        ev.calendarEventId ?? (meta.googleEventId as string) ?? null,
      googleLink: ev.calendarEventLink ?? (meta.googleLink as string) ?? null,
      calendarSyncStatus:
        ev.calendarSyncStatus ?? CalendarSyncStatus.NOT_REQUIRED,
      calendarSyncVersion: ev.calendarSyncVersion ?? 0,
      calendarSyncedVersion: ev.calendarSyncedVersion ?? 0,
      source: 'platform',
      readOnly: false,
      cancellationSource:
        typeof meta.cancellationSource === 'string'
          ? meta.cancellationSource
          : null,
      cancellationReason:
        typeof meta.cancellationReason === 'string'
          ? meta.cancellationReason
          : null,
      cancellationRecordedAt:
        typeof meta.cancellationRecordedAt === 'string'
          ? meta.cancellationRecordedAt
          : null,
      calendarNotices: (ev.calendarPatientNotices ?? []).map((notice) => ({
        type: notice.type,
        previousStartsAt: notice.previousStartsAt?.toISOString() ?? null,
        newStartsAt: notice.newStartsAt?.toISOString() ?? null,
        reasonCode: notice.reasonCode,
        occurredAt: notice.occurredAt.toISOString(),
      })),
    };
  }
}
