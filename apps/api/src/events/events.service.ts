import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarService, GoogleCalendarSyncError } from '../calendar/calendar.service';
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
  private readonly logger = new Logger(EventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly calendarService: CalendarService,
  ) {}

  async findAll(
    tenantId: string,
    from?: string,
    to?: string,
    contactId?: string,
    professionalId?: string,
    reconcile = false,
  ) {
    const events = await this.prisma.event.findMany({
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
      },
      orderBy: { startsAt: 'asc' },
    });

    if (!reconcile) return events.map(this.toResponse);

    const reconciled = await this.reconcileWithGoogleCalendar(tenantId, events);
    return reconciled.map(this.toResponse);
  }

  /**
   * For each event with a googleEventId, ask Google Calendar what it really looks
   * like NOW. Three outcomes per event:
   *   - GCal returns null (event was deleted/cancelled in GCal UI) → mark as cancelled
   *     with metadata.autoCancelledReason='gcal-deleted-externally'.
   *   - GCal returns a different startsAt → update DB to match GCal (doctor moved the
   *     event in the UI). Same metadata stamp under 'reconciledStartsAt'.
   *   - GCal matches → no-op.
   *
   * Per-event failures (transient GCal/network errors) are logged and the original DB
   * row is kept — better to show a stale-but-real event than to lose data. The bot
   * path passes reconcile=true so patients listing their consultas always see the
   * current GCal truth; the web UI calendar view does NOT reconcile (it would round-trip
   * every paint).
   */
  private async reconcileWithGoogleCalendar<
    E extends {
      id: string;
      startsAt: Date;
      status: string;
      metadata: unknown;
      professionalId: string | null;
    },
  >(tenantId: string, events: E[]): Promise<E[]> {
    if (events.length === 0) return events;

    const mirrorByProf = new Map<string | null, boolean>();
    const isMirrored = async (profId: string | null): Promise<boolean> => {
      if (mirrorByProf.has(profId)) return mirrorByProf.get(profId)!;
      const ok = await this.calendarService.shouldMirrorToGoogle(tenantId, profId ?? undefined);
      mirrorByProf.set(profId, ok);
      return ok;
    };

    const results = await Promise.all(
      events.map(async (ev) => {
        if (ev.status === 'cancelled') return ev;
        const meta = (ev.metadata ?? {}) as Record<string, unknown>;
        const googleEventId = meta.googleEventId as string | undefined;
        if (!googleEventId) return ev;
        if (!(await isMirrored(ev.professionalId))) return ev;

        let gcalState: { startsAt: string; status: string } | null;
        try {
          gcalState = await this.calendarService.getGoogleEvent(
            tenantId,
            googleEventId,
            ev.professionalId ?? undefined,
          );
        } catch (err) {
          this.logger.warn(`Reconcile skipped for event ${ev.id} (GCal lookup failed): ${String(err)}`);
          return ev;
        }

        const stampedAt = new Date().toISOString();
        if (gcalState === null) {
          const updated = await this.prisma.event.update({
            where: { id: ev.id },
            data: {
              status: 'cancelled',
              metadata: { ...meta, autoCancelledReason: 'gcal-deleted-externally', autoCancelledAt: stampedAt },
            },
            include: {
              contact: { select: { id: true, name: true, phone: true } },
              professional: { select: { name: true } },
            },
          });
          return updated as unknown as E;
        }

        const gcalStartMs = new Date(gcalState.startsAt).getTime();
        if (gcalStartMs !== ev.startsAt.getTime()) {
          // Doctor moved the event in GCal — bring DB in line. Skip if a non-cancelled
          // event already exists at the new time (partial unique index would block);
          // log and keep the old row so we don't crash the patient's request.
          const conflict = await this.prisma.event.findFirst({
            where: {
              tenantId,
              professionalId: ev.professionalId,
              startsAt: new Date(gcalStartMs),
              status: { notIn: ['cancelled'] },
              NOT: { id: ev.id },
            },
            select: { id: true },
          });
          if (conflict) {
            this.logger.warn(
              `Reconcile skipped time-shift for ${ev.id}: target slot ${gcalState.startsAt} already taken by ${conflict.id}`,
            );
            return ev;
          }
          const updated = await this.prisma.event.update({
            where: { id: ev.id },
            data: {
              startsAt: new Date(gcalStartMs),
              metadata: { ...meta, reconciledStartsAt: stampedAt, previousStartsAt: ev.startsAt.toISOString() },
            },
            include: {
              contact: { select: { id: true, name: true, phone: true } },
              professional: { select: { name: true } },
            },
          });
          return updated as unknown as E;
        }

        return ev;
      }),
    );

    return results;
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
      throw new BadRequestException('Não é permitido agendar para um horário no passado.');
    }

    // 2. Enforce per-professional working hours + slot-grid alignment.
    if (dto.professionalId) {
      const sched = await this.loadProfessionalSchedule(tenantId, dto.professionalId);
      if (!isWithinWorkingHours(sched.workingHours, startsAt, sched.slotDurationMins)) {
        throw new BadRequestException(
          'Horário fora do expediente do profissional. Verifique os dias e horários atendidos.',
        );
      }
      if (!alignsWithSlotGrid(sched.workingHours, startsAt, sched.slotDurationMins)) {
        throw new BadRequestException(
          `Horário não bate com a grade de ${sched.slotDurationMins} min do profissional.`,
        );
      }
      await this.expireStaleReservations(tenantId, dto.professionalId, startsAt);
    }

    // Get contact name for Google Calendar description
    let contactName: string | undefined;
    if (dto.contactId) {
      const contact = await this.prisma.contact.findFirst({ where: { id: dto.contactId, tenantId }, select: { name: true } });
      contactName = contact?.name;
    }

    // 3. Create — relies on the partial unique index (tenant, professional, startsAt)
    //    to catch concurrent double-bookings. P2002 → friendly 409.
    let ev;
    try {
      ev = await this.prisma.event.create({
        data: {
          tenantId,
          title: dto.title,
          type: dto.type ?? 'consulta',
          startsAt,
          endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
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
    } catch (err: unknown) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException('Este horário acabou de ser reservado por outro paciente.');
      }
      throw err;
    }

    await this.mirrorToGoogleOrRollback(tenantId, ev, dto.title, dto.startsAt, contactName, dto.professionalId);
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
      throw new BadRequestException('Não é permitido reservar um horário no passado.');
    }
    if (dto.professionalId) {
      const sched = await this.loadProfessionalSchedule(tenantId, dto.professionalId);
      if (!isWithinWorkingHours(sched.workingHours, startsAt, sched.slotDurationMins)) {
        throw new BadRequestException(
          'Horário fora do expediente do profissional. Verifique os dias e horários atendidos.',
        );
      }
      if (!alignsWithSlotGrid(sched.workingHours, startsAt, sched.slotDurationMins)) {
        throw new BadRequestException(
          `Horário não bate com a grade de ${sched.slotDurationMins} min do profissional.`,
        );
      }
      await this.expireStaleReservations(tenantId, dto.professionalId, startsAt);
    }

    const reservedUntil = new Date(Date.now() + RESERVATION_TTL_MS);
    try {
      const ev = await this.prisma.event.create({
        data: {
          tenantId,
          title: dto.title,
          type: dto.type ?? 'consulta',
          startsAt,
          endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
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
      return { ...this.toResponse(ev), reservedUntil: reservedUntil.toISOString() };
    } catch (err: unknown) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException('Este horário acabou de ser reservado por outro paciente.');
      }
      throw err;
    }
  }

  /**
   * Convert a reservation into a confirmed event. Validates the reservation
   * still belongs to this tenant, is in 'reserved' state, and hasn't expired.
   * Then syncs to Google Calendar (rolling back on sync failure).
   */
  async confirmReservation(tenantId: string, id: string) {
    const ev = await this.prisma.event.findFirst({
      where: { id, tenantId },
      include: { contact: { select: { id: true, name: true, phone: true } }, professional: { select: { name: true } } },
    });
    if (!ev) throw new NotFoundException('Reserva não encontrada');
    if (ev.status === 'scheduled') return this.toResponse(ev); // idempotent: already confirmed
    if (ev.status !== 'reserved') throw new BadRequestException(`Reserva está em estado '${ev.status}', não pode confirmar.`);
    if (!ev.reservedUntil || ev.reservedUntil.getTime() < Date.now()) {
      throw new ConflictException('A reserva expirou. Por favor, escolha o horário novamente.');
    }

    const updated = await this.prisma.event.update({
      where: { id },
      data: { status: 'scheduled', reservedUntil: null },
      include: { contact: { select: { id: true, name: true, phone: true } }, professional: { select: { name: true } } },
    });

    await this.mirrorToGoogleOrRollback(
      tenantId,
      updated,
      updated.title,
      updated.startsAt.toISOString(),
      updated.contact?.name,
      updated.professionalId ?? undefined,
    );
    return this.toResponse(updated);
  }

  /**
   * Release a reservation (patient declined). Idempotent: no-op for already-cancelled.
   */
  async releaseReservation(tenantId: string, id: string) {
    const ev = await this.prisma.event.findFirst({ where: { id, tenantId }, select: { id: true, status: true } });
    if (!ev) throw new NotFoundException('Reserva não encontrada');
    if (ev.status === 'cancelled') return { id, status: 'cancelled' };
    if (ev.status !== 'reserved') {
      throw new BadRequestException(`Não é possível liberar evento em estado '${ev.status}'.`);
    }
    await this.prisma.event.update({ where: { id }, data: { status: 'cancelled', reservedUntil: null } });
    return { id, status: 'cancelled' };
  }

  private async expireStaleReservations(tenantId: string, professionalId: string, startsAt: Date) {
    await this.prisma.event.updateMany({
      where: {
        tenantId,
        professionalId,
        startsAt,
        status: 'reserved',
        reservedUntil: { lt: new Date() },
      },
      data: { status: 'cancelled' },
    });
  }

  private async mirrorToGoogleOrRollback(
    tenantId: string,
    ev: { id: string; metadata: unknown },
    title: string,
    startsAtIso: string,
    contactName: string | undefined,
    professionalId: string | undefined,
  ) {
    const mirrorRequired = await this.calendarService.shouldMirrorToGoogle(tenantId, professionalId);
    if (!mirrorRequired) return;
    try {
      const googleResult = await this.calendarService.createGoogleEvent(tenantId, {
        title,
        startsAt: startsAtIso,
        durationMins: 30,
        contactName,
      }, professionalId);
      const currentMeta = (ev.metadata ?? {}) as Record<string, unknown>;
      await this.prisma.event.update({
        where: { id: ev.id },
        data: { metadata: { ...currentMeta, googleEventId: googleResult.googleEventId, googleLink: googleResult.htmlLink } },
      });
    } catch (err) {
      if (err instanceof GoogleCalendarSyncError) {
        await this.prisma.event.delete({ where: { id: ev.id } }).catch((rollbackErr) => {
          this.logger.error(`Failed to roll back event ${ev.id} after GCal sync error: ${String(rollbackErr)}`);
        });
        throw new ServiceUnavailableException('Não conseguimos sincronizar com a agenda do médico. Tente novamente em instantes.');
      }
      throw err;
    }
  }

  async update(tenantId: string, id: string, patch: { status?: string; title?: string; startsAt?: string; endsAt?: string }) {
    if (patch.startsAt) {
      const newStart = new Date(patch.startsAt);
      if (Number.isNaN(newStart.getTime())) throw new BadRequestException('startsAt inválido');
      if (newStart.getTime() < Date.now() + PAST_LEAD_MS) {
        throw new BadRequestException('Não é permitido reagendar para um horário no passado.');
      }
      const current = await this.prisma.event.findFirst({ where: { id, tenantId }, select: { professionalId: true } });
      if (current?.professionalId) {
        const sched = await this.loadProfessionalSchedule(tenantId, current.professionalId);
        if (!isWithinWorkingHours(sched.workingHours, newStart, sched.slotDurationMins)) {
          throw new BadRequestException(
            'Horário fora do expediente do profissional. Verifique os dias e horários atendidos.',
          );
        }
        if (!alignsWithSlotGrid(sched.workingHours, newStart, sched.slotDurationMins)) {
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
    let ev;
    try {
      ev = await this.prisma.event.update({
        where: { id },
        data: {
          ...(patch.status && { status: patch.status }),
          ...(patch.title && { title: patch.title }),
          ...(patch.startsAt && { startsAt: new Date(patch.startsAt) }),
          ...(patch.endsAt && { endsAt: new Date(patch.endsAt) }),
        },
        include: {
          contact: { select: { id: true, name: true, phone: true } },
          professional: { select: { name: true } },
        },
      });
    } catch (err: unknown) {
      if (this.isUniqueViolation(err)) {
        throw new ConflictException('Este horário acabou de ser reservado por outro paciente.');
      }
      throw err;
    }

    // Mirror to Google Calendar (per-doctor calendar if set). Sync failures here
    // do NOT undo the reschedule — the DB is the source of truth; we just stamp
    // googleSyncError so a reconciliation job can retry later.
    const meta = (ev.metadata ?? {}) as Record<string, unknown>;
    const googleEventId = meta.googleEventId as string | undefined;
    if (googleEventId) {
      try {
        await this.calendarService.updateGoogleEvent(tenantId, googleEventId, {
          title: patch.title,
          startsAt: patch.startsAt,
        }, ev.professionalId ?? undefined);
      } catch (err) {
        if (err instanceof GoogleCalendarSyncError) {
          await this.stampSyncError(ev.id, meta, 'update', err.message);
        } else {
          throw err;
        }
      }
    }

    return this.toResponse(ev);
  }

  async remove(tenantId: string, id: string) {
    const ev = await this.prisma.event.findFirst({ where: { id, tenantId }, select: { id: true, metadata: true, professionalId: true } });
    if (!ev) throw new NotFoundException('Evento não encontrado');

    await this.prisma.event.update({ where: { id }, data: { status: 'cancelled' } });

    // Mirror cancellation to Google Calendar (per-doctor calendar if set). Same as
    // update: don't un-cancel on sync failure — stamp metadata for retry.
    const meta = (ev.metadata ?? {}) as Record<string, unknown>;
    const googleEventId = meta.googleEventId as string | undefined;
    if (googleEventId) {
      try {
        await this.calendarService.deleteGoogleEvent(tenantId, googleEventId, ev.professionalId ?? undefined);
      } catch (err) {
        if (err instanceof GoogleCalendarSyncError) {
          await this.stampSyncError(ev.id, meta, 'delete', err.message);
        } else {
          throw err;
        }
      }
    }

    return { id };
  }

  private async stampSyncError(eventId: string, meta: Record<string, unknown>, op: 'update' | 'delete', message: string): Promise<void> {
    await this.prisma.event.update({
      where: { id: eventId },
      data: {
        metadata: {
          ...meta,
          googleSyncError: { op, message, at: new Date().toISOString() },
        },
      },
    });
  }

  async getAvailableSlots(tenantId: string, date: string, professionalId?: string, durationMinsOverride?: number): Promise<string[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('date deve ser YYYY-MM-DD');

    const provider = await this.calendarService.getProvider(tenantId);
    const profHasGcal = professionalId ? await this.calendarService.professionalHasGoogleCalendar(professionalId) : false;

    // Resolve schedule (defaults if no professional or unconfigured professional).
    let workingHours: WorkingHours = DEFAULT_WORKING_HOURS;
    let durationMins = durationMinsOverride ?? 30;
    if (professionalId) {
      const sched = await this.loadProfessionalSchedule(tenantId, professionalId);
      workingHours = sched.workingHours;
      durationMins = durationMinsOverride ?? sched.slotDurationMins;
    }

    const candidate = enumerateSlotsForDay(workingHours, date, durationMins);
    if (candidate.length === 0) return [];

    // Past-time cutoff (5-minute lead).
    const nowWithLead = Date.now() + PAST_LEAD_MS;
    const future = candidate.filter(iso => Date.parse(iso) >= nowWithLead);
    if (future.length === 0) return [];

    // Day bounds (BRT calendar day → UTC instants) for the DB lookup.
    const dayStartUtc = new Date(`${date}T00:00:00${'-03:00'}`);
    const dayEndUtc = new Date(dayStartUtc.getTime() + 24 * 60 * 60_000);

    const booked = await this.prisma.event.findMany({
      where: {
        tenantId,
        ...(professionalId && { professionalId }),
        status: { notIn: ['cancelled'] },
        startsAt: { gte: dayStartUtc, lt: dayEndUtc },
      },
      select: { id: true, startsAt: true, status: true, reservedUntil: true, metadata: true },
    });
    const nowMs = Date.now();
    const isActiveReservation = (e: { status: string; reservedUntil: Date | null }) =>
      e.status === 'reserved' && e.reservedUntil != null && e.reservedUntil.getTime() > nowMs;
    const dbBookedSet = new Set(
      booked
        .filter((e) => e.status !== 'reserved' || isActiveReservation(e))
        .map((e) => e.startsAt.toISOString()),
    );

    if (provider === 'google' || profHasGcal) {
      try {
        const gcalSlots = await this.calendarService.getAvailableSlotsFor(tenantId, date, durationMins, professionalId);
        const gcalFreeSet = new Set(gcalSlots);
        // GCal is the source of truth for confirmed bookings — doctors manage their
        // calendar directly there. Any DB row at a time GCal now reports as free is
        // an orphan (event deleted in GCal UI). Auto-cancel them so the slot can be
        // booked again (the partial unique index otherwise blocks the next reserve).
        // Pre-reservations (status='reserved' within TTL) are NOT orphans — they
        // haven't been mirrored to GCal yet — so they always keep blocking.
        const orphans = booked.filter(
          (e) => !isActiveReservation(e) && gcalFreeSet.has(e.startsAt.toISOString()),
        );
        if (orphans.length > 0) {
          this.logger.log(
            `Auto-cancelling ${orphans.length} orphaned event(s) — deleted in GCal UI: ${orphans.map((o) => o.id).join(', ')}`,
          );
          const stampedAt = new Date().toISOString();
          await Promise.all(
            orphans.map((o) =>
              this.prisma.event.update({
                where: { id: o.id },
                data: {
                  status: 'cancelled',
                  metadata: {
                    ...((o.metadata as Record<string, unknown> | null) ?? {}),
                    autoCancelledReason: 'gcal-deleted-externally',
                    autoCancelledAt: stampedAt,
                  },
                },
              }),
            ),
          );
          for (const o of orphans) dbBookedSet.delete(o.startsAt.toISOString());
        }
        return future.filter((iso) => !dbBookedSet.has(iso) && gcalFreeSet.has(iso));
      } catch (err) {
        this.logger.warn(`GCal slots unavailable, falling back to DB-only: ${String(err)}`);
      }
    }

    return future.filter((iso) => !dbBookedSet.has(iso));
  }

  private async loadProfessionalSchedule(tenantId: string, professionalId: string): Promise<ProfessionalSchedule> {
    const prof = await this.prisma.professional.findFirst({
      where: { id: professionalId, tenantId },
      select: { workingHours: true, slotDurationMins: true },
    });
    if (!prof) throw new NotFoundException('Profissional não encontrado');
    const wh = isValidWorkingHours(prof.workingHours) ? (prof.workingHours as WorkingHours) : DEFAULT_WORKING_HOURS;
    return { workingHours: wh, slotDurationMins: prof.slotDurationMins ?? 30 };
  }

  private isUniqueViolation(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { code?: string };
    return e.code === 'P2002';
  }

  async addToWaitlist(tenantId: string, dto: { contactId: string; professionalId?: string; type?: string; notes?: string }) {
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

  private toResponse(ev: {
    id: string; title: string; type: string | null; startsAt: Date; endsAt: Date | null;
    status: string; metadata: unknown;
    contact: { id: string; name: string; phone: string | null } | null;
    professional: { name: string } | null;
  }) {
    const meta = (ev.metadata ?? {}) as Record<string, unknown>;
    return {
      id: ev.id,
      title: ev.title,
      type: ev.type ?? 'consulta',
      startsAt: ev.startsAt.toISOString(),
      endsAt: ev.endsAt?.toISOString() ?? null,
      status: ev.status,
      contactId: ev.contact?.id ?? null,
      contactName: ev.contact?.name ?? null,
      contactPhone: ev.contact?.phone ?? null,
      professionalName: ev.professional?.name ?? null,
      notes: (meta.notes as string) ?? null,
      googleEventId: (meta.googleEventId as string) ?? null,
      googleLink: (meta.googleLink as string) ?? null,
    };
  }
}
