import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarService } from '../calendar/calendar.service';
import { CreateEventDto } from './dto/create-event.dto';

@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly calendarService: CalendarService,
  ) {}

  async findAll(tenantId: string, from?: string, to?: string, contactId?: string, professionalId?: string) {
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
    return events.map(this.toResponse);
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
    const provider = await this.calendarService.getProvider(tenantId);

    // Get contact name for Google Calendar description
    let contactName: string | undefined;
    if (dto.contactId) {
      const contact = await this.prisma.contact.findFirst({ where: { id: dto.contactId, tenantId }, select: { name: true } });
      contactName = contact?.name;
    }

    // Create in internal DB first
    const ev = await this.prisma.event.create({
      data: {
        tenantId,
        title: dto.title,
        type: dto.type ?? 'consulta',
        startsAt: new Date(dto.startsAt),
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

    // Mirror to Google Calendar if configured (per-doctor calendar if set)
    if (provider === 'google') {
      const googleResult = await this.calendarService.createGoogleEvent(tenantId, {
        title: dto.title,
        startsAt: dto.startsAt,
        durationMins: 30,
        contactName,
      }, dto.professionalId);
      if (googleResult) {
        const currentMeta = (ev.metadata ?? {}) as Record<string, unknown>;
        await this.prisma.event.update({
          where: { id: ev.id },
          data: { metadata: { ...currentMeta, googleEventId: googleResult.googleEventId, googleLink: googleResult.htmlLink } },
        });
      }
    }

    return this.toResponse(ev);
  }

  async update(tenantId: string, id: string, patch: { status?: string; title?: string; startsAt?: string; endsAt?: string }) {
    if (patch.startsAt) {
      const current = await this.prisma.event.findFirst({ where: { id, tenantId }, select: { professionalId: true } });
      if (current) {
        const conflict = await this.prisma.event.findFirst({
          where: {
            tenantId,
            startsAt: new Date(patch.startsAt),
            status: { notIn: ['cancelled'] },
            NOT: { id },
            ...(current.professionalId && { professionalId: current.professionalId }),
          },
        });
        if (conflict) throw new BadRequestException('Horário já está ocupado');
      }
    }
    const ev = await this.prisma.event.update({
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

    // Mirror to Google Calendar (per-doctor calendar if set)
    const meta = (ev.metadata ?? {}) as Record<string, unknown>;
    const googleEventId = meta.googleEventId as string | undefined;
    if (googleEventId) {
      await this.calendarService.updateGoogleEvent(tenantId, googleEventId, {
        title: patch.title,
        startsAt: patch.startsAt,
      }, ev.professionalId ?? undefined);
    }

    return this.toResponse(ev);
  }

  async remove(tenantId: string, id: string) {
    const ev = await this.prisma.event.findFirst({ where: { id, tenantId }, select: { id: true, metadata: true, professionalId: true } });
    if (!ev) throw new NotFoundException('Evento não encontrado');

    await this.prisma.event.update({ where: { id }, data: { status: 'cancelled' } });

    // Mirror cancellation to Google Calendar (per-doctor calendar if set)
    const meta = (ev.metadata ?? {}) as Record<string, unknown>;
    const googleEventId = meta.googleEventId as string | undefined;
    if (googleEventId) {
      await this.calendarService.deleteGoogleEvent(tenantId, googleEventId, ev.professionalId ?? undefined);
    }

    return { id };
  }

  async getAvailableSlots(tenantId: string, date: string, professionalId?: string, durationMins = 30): Promise<string[]> {
    const provider = await this.calendarService.getProvider(tenantId);
    const profHasGcal = professionalId ? await this.calendarService.professionalHasGoogleCalendar(professionalId) : false;

    // Business hours 08:00–18:00 BRT = 11:00–21:00 UTC
    const dayStart = new Date(`${date}T11:00:00.000Z`);
    const dayEnd   = new Date(`${date}T21:00:00.000Z`);

    const slots: Date[] = [];
    let cur = new Date(dayStart);
    while (cur < dayEnd) {
      slots.push(new Date(cur));
      cur = new Date(cur.getTime() + durationMins * 60_000);
    }

    // Always check DB bookings regardless of calendar provider
    const booked = await this.prisma.event.findMany({
      where: {
        tenantId,
        ...(professionalId && { professionalId }),
        status: { notIn: ['cancelled'] },
        startsAt: { gte: dayStart, lt: dayEnd },
      },
      select: { startsAt: true },
    });
    const dbBookedSet = new Set(booked.map(e => e.startsAt.toISOString()));

    // For GCal-enabled professionals/tenants, also filter by GCal availability
    if (provider === 'google' || profHasGcal) {
      try {
        const gcalSlots = await this.calendarService.getAvailableSlotsFor(tenantId, date, durationMins, professionalId);
        const gcalFreeSet = new Set(gcalSlots);
        // Slot is available only if free in BOTH GCal AND DB
        return slots
          .filter(s => !dbBookedSet.has(s.toISOString()) && gcalFreeSet.has(s.toISOString()))
          .map(s => s.toISOString());
      } catch (err) {
        this.logger.warn(`GCal slots unavailable, falling back to DB-only: ${String(err)}`);
      }
    }

    return slots.filter(s => !dbBookedSet.has(s.toISOString())).map(s => s.toISOString());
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
