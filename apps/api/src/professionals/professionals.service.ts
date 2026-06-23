import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EventsService } from '../events/events.service';
import { DEFAULT_WORKING_HOURS, isValidWorkingHours, WorkingHours } from '../events/schedule.helpers';

interface ProfMeta {
  specialty?: string;
  crm?: string;
  bio?: string;
  consultationPriceCents?: number;
  returnPriceCents?: number;
  consultationDurationMins?: number;
  googleCalendar?: {
    accessToken?: string;
    refreshToken?: string;
    calendarId?: string;
    disconnectedAt?: string;
    disconnectedReason?: string;
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface UpsertDto {
  name?: string;
  email?: string;
  phone?: string;
  specialty?: string;
  crm?: string;
  bio?: string;
  workingHours?: unknown;
  slotDurationMins?: number;
}

@Injectable()
export class ProfessionalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventsService: EventsService,
  ) {}

  private toResponse(p: {
    id: string; name: string; email: string | null; phone: string | null;
    metadata: unknown; workingHours: unknown; slotDurationMins: number;
  }) {
    const meta = (p.metadata ?? {}) as ProfMeta;
    const wh = isValidWorkingHours(p.workingHours) ? (p.workingHours as WorkingHours) : DEFAULT_WORKING_HOURS;
    const gc = meta.googleCalendar ?? {};
    // Public summary only — NEVER leak accessToken/refreshToken to the API response.
    // The bot needs `connected` + `disconnectedAt` to decide whether to offer slots.
    const calendarStatus = {
      connected: !!(gc.accessToken && gc.refreshToken && gc.calendarId) && !gc.disconnectedAt,
      disconnectedAt: gc.disconnectedAt ?? null,
      disconnectedReason: gc.disconnectedReason ?? null,
    };
    return {
      id: p.id,
      name: p.name,
      email: p.email ?? null,
      phone: p.phone ?? null,
      specialty: meta.specialty ?? null,
      crm: meta.crm ?? null,
      bio: meta.bio ?? null,
      consultationPriceCents: meta.consultationPriceCents ?? null,
      returnPriceCents: meta.returnPriceCents ?? null,
      consultationDurationMins: meta.consultationDurationMins ?? null,
      workingHours: wh,
      slotDurationMins: p.slotDurationMins ?? 30,
      calendarStatus,
    };
  }

  async findAll(tenantId: string, specialtyQuery?: string) {
    const profs = await this.prisma.professional.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
    });
    const mapped = profs.map((p) => this.toResponse(p));
    if (!specialtyQuery) return mapped;
    const q = specialtyQuery.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return mapped.filter((p) => {
      const s = (p.specialty ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      return s.includes(q) || q.includes(s);
    });
  }

  async findOne(tenantId: string, id: string) {
    const p = await this.prisma.professional.findFirst({ where: { id, tenantId } });
    if (!p) return null;
    return this.toResponse(p);
  }

  async create(tenantId: string, dto: UpsertDto & { name: string }) {
    const workingHours = this.validateWorkingHours(dto.workingHours);
    const slotDurationMins = this.validateSlotDuration(dto.slotDurationMins) ?? 30;
    const p = await this.prisma.professional.create({
      data: {
        tenantId,
        name: dto.name,
        email: dto.email,
        phone: dto.phone,
        metadata: { specialty: dto.specialty, crm: dto.crm, bio: dto.bio },
        workingHours: JSON.parse(JSON.stringify(workingHours ?? DEFAULT_WORKING_HOURS)) as object,
        slotDurationMins,
      },
    });
    return this.toResponse(p);
  }

  async update(tenantId: string, id: string, dto: UpsertDto) {
    const existing = await this.prisma.professional.findFirst({ where: { id, tenantId } });
    if (!existing) return null;
    const currentMeta = (existing.metadata ?? {}) as ProfMeta;
    const workingHours = this.validateWorkingHours(dto.workingHours);
    const slotDurationMins = this.validateSlotDuration(dto.slotDurationMins);
    const p = await this.prisma.professional.update({
      where: { id },
      data: {
        ...(dto.name && { name: dto.name }),
        ...(dto.email !== undefined && { email: dto.email }),
        ...(dto.phone !== undefined && { phone: dto.phone }),
        ...(workingHours !== undefined && { workingHours: JSON.parse(JSON.stringify(workingHours)) as object }),
        ...(slotDurationMins !== undefined && { slotDurationMins }),
        metadata: JSON.parse(JSON.stringify({
          ...currentMeta,
          ...(dto.specialty !== undefined && { specialty: dto.specialty }),
          ...(dto.crm !== undefined && { crm: dto.crm }),
          ...(dto.bio !== undefined && { bio: dto.bio }),
        })) as object,
      },
    });
    return this.toResponse(p);
  }

  private validateWorkingHours(raw: unknown): WorkingHours | undefined {
    if (raw === undefined) return undefined;
    if (!isValidWorkingHours(raw)) {
      throw new BadRequestException(
        'workingHours inválido. Use { "0":[], "1":[{"start":"HH:MM","end":"HH:MM"}], ... } (0=domingo, 6=sábado).',
      );
    }
    return raw as WorkingHours;
  }

  private validateSlotDuration(raw: unknown): number | undefined {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 5 || raw > 240) {
      throw new BadRequestException('slotDurationMins deve ser inteiro entre 5 e 240.');
    }
    return raw;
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
    // Normalize the loop anchor to a YYYY-MM-DD in BRT so we never skip "today" due to UTC offset.
    // The day always starts at i=0 (today) and walks forward — past slots are filtered downstream
    // by getAvailableSlots, so today returning [] simply rolls to tomorrow.
    const anchor = startDate ?? this.todayBrt();

    // Always check the EventsService path first — it consults BOTH the DB and (when present) GCal,
    // so it is the single source of truth for "is this slot bookable right now".
    for (let i = 0; i < daysAhead; i++) {
      const dateStr = this.addDaysBrt(anchor, i);
      const slots = await this.eventsService.getAvailableSlots(tenantId, dateStr, professionalId, durationMins);
      if (slots.length > 0) return { date: dateStr, slots };
    }
    return null;
  }

  private todayBrt(): string {
    // 'pt-BR' with timeZone returns 'DD/MM/YYYY'; flip to ISO.
    const [d, m, y] = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }).split('/');
    return `${y}-${m}-${d}`;
  }

  private addDaysBrt(dateStr: string, days: number): string {
    // Treat input as a BRT calendar date; add N days. Anchoring at noon avoids DST/UTC edge cases.
    const base = new Date(`${dateStr}T12:00:00-03:00`);
    base.setUTCDate(base.getUTCDate() + days);
    const [d, m, y] = base.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }).split('/');
    return `${y}-${m}-${d}`;
  }
}
