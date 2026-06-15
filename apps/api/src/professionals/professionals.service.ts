import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EventsService } from '../events/events.service';
import { CalendarService } from '../calendar/calendar.service';
import { GoogleCalendarService } from '../calendar/google-calendar.service';

interface ProfMeta { specialty?: string; crm?: string; bio?: string; }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class ProfessionalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventsService: EventsService,
    private readonly calendarService: CalendarService,
    private readonly googleCalendarService: GoogleCalendarService,
  ) {}

  async findAll(tenantId: string, specialtyQuery?: string) {
    const profs = await this.prisma.professional.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
    });
    const mapped = profs.map((p) => {
      const meta = (p.metadata ?? {}) as ProfMeta;
      return {
        id: p.id,
        name: p.name,
        email: p.email ?? null,
        phone: p.phone ?? null,
        specialty: meta.specialty ?? null,
        crm: meta.crm ?? null,
        bio: meta.bio ?? null,
      };
    });
    if (!specialtyQuery) return mapped;
    const q = specialtyQuery.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return mapped.filter((p) => {
      const s = (p.specialty ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      // Match in either direction: "cardiologistas" contains "cardiologia", and vice versa
      return s.includes(q) || q.includes(s);
    });
  }

  async findOne(tenantId: string, id: string) {
    const p = await this.prisma.professional.findFirst({ where: { id, tenantId } });
    if (!p) return null;
    const meta = (p.metadata ?? {}) as ProfMeta;
    return { id: p.id, name: p.name, email: p.email ?? null, phone: p.phone ?? null, specialty: meta.specialty ?? null, crm: meta.crm ?? null, bio: meta.bio ?? null };
  }

  async create(tenantId: string, dto: { name: string; email?: string; phone?: string; specialty?: string; crm?: string; bio?: string }) {
    const p = await this.prisma.professional.create({
      data: {
        tenantId,
        name: dto.name,
        email: dto.email,
        phone: dto.phone,
        metadata: { specialty: dto.specialty, crm: dto.crm, bio: dto.bio },
      },
    });
    const meta = (p.metadata ?? {}) as ProfMeta;
    return { id: p.id, name: p.name, email: p.email ?? null, phone: p.phone ?? null, specialty: meta.specialty ?? null, crm: meta.crm ?? null, bio: meta.bio ?? null };
  }

  async update(tenantId: string, id: string, dto: { name?: string; email?: string; phone?: string; specialty?: string; crm?: string; bio?: string }) {
    const existing = await this.prisma.professional.findFirst({ where: { id, tenantId } });
    if (!existing) return null;
    const currentMeta = (existing.metadata ?? {}) as ProfMeta;
    const p = await this.prisma.professional.update({
      where: { id },
      data: {
        ...(dto.name && { name: dto.name }),
        ...(dto.email !== undefined && { email: dto.email }),
        ...(dto.phone !== undefined && { phone: dto.phone }),
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        metadata: JSON.parse(JSON.stringify({
          ...currentMeta,
          ...(dto.specialty !== undefined && { specialty: dto.specialty }),
          ...(dto.crm !== undefined && { crm: dto.crm }),
          ...(dto.bio !== undefined && { bio: dto.bio }),
        })),
      },
    });
    const meta = (p.metadata ?? {}) as ProfMeta;
    return { id: p.id, name: p.name, email: p.email ?? null, phone: p.phone ?? null, specialty: meta.specialty ?? null, crm: meta.crm ?? null, bio: meta.bio ?? null };
  }

  async remove(tenantId: string, id: string) {
    await this.prisma.professional.delete({ where: { id } });
    return { id };
  }

  async getSlots(tenantId: string, professionalId: string, date: string, durationMins = 30) {
    return this.eventsService.getAvailableSlots(tenantId, date, professionalId, durationMins);
  }

  async findNextAvailable(tenantId: string, professionalId: string, daysAhead = 14, durationMins = 30, startDate?: string): Promise<{ date: string; slots: string[] } | null> {
    if (!UUID_RE.test(professionalId)) throw new BadRequestException(`professionalId must be a UUID, got: '${professionalId}'`);
    const start = startDate ? new Date(`${startDate}T00:00:00.000Z`) : new Date();
    // When startDate is given, offset by -1 so loop starts exactly on startDate (loop adds i=1..daysAhead)
    if (startDate) start.setDate(start.getDate() - 1);

    // Check once if professional has own Google Calendar — avoid N DB queries in the loop
    const profHasGoogle = await this.calendarService.professionalHasGoogleCalendar(professionalId);
    const tenantProvider = await this.calendarService.getProvider(tenantId);
    const useGoogle = profHasGoogle || tenantProvider === 'google';

    if (useGoogle) {
      // Fetch tokens once and reuse for all date checks
      try {
        const { accessToken, refreshToken, calendarId } = await this.calendarService.getGoogleTokensFor(tenantId, professionalId);
        for (let i = 1; i <= daysAhead; i++) {
          const d = new Date(start);
          d.setDate(start.getDate() + i);
          const dateStr = d.toISOString().slice(0, 10);
          const slots = await this.googleCalendarService.getAvailableSlots(accessToken, refreshToken, calendarId, dateStr, durationMins);
          if (slots.length > 0) return { date: dateStr, slots };
        }
        return null;
      } catch {
        // Fall through to internal if Google fails
      }
    }

    // Internal calendar fallback
    for (let i = 1; i <= daysAhead; i++) {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      const dateStr = d.toISOString().slice(0, 10);
      const slots = await this.eventsService.getAvailableSlots(tenantId, dateStr, professionalId, durationMins);
      if (slots.length > 0) return { date: dateStr, slots };
    }
    return null;
  }
}
