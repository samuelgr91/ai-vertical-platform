import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateEventDto } from './dto/create-event.dto';

@Injectable()
export class EventsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(tenantId: string, from?: string, to?: string) {
    const events = await this.prisma.event.findMany({
      where: {
        tenantId,
        ...(from && { startsAt: { gte: new Date(from) } }),
        ...(to && { startsAt: { lte: new Date(to) } }),
      },
      include: {
        contact: { select: { name: true, phone: true } },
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
        contact: { select: { name: true, phone: true } },
        professional: { select: { name: true } },
      },
    });
    if (!ev) throw new NotFoundException('Evento não encontrado');
    return this.toResponse(ev);
  }

  async create(tenantId: string, dto: CreateEventDto) {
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
        metadata: dto.notes ? { notes: dto.notes } : undefined,
      },
      include: {
        contact: { select: { name: true, phone: true } },
        professional: { select: { name: true } },
      },
    });
    return this.toResponse(ev);
  }

  async update(tenantId: string, id: string, patch: { status?: string; title?: string; endsAt?: string }) {
    await this.findOne(tenantId, id);
    const ev = await this.prisma.event.update({
      where: { id },
      data: {
        ...(patch.status && { status: patch.status }),
        ...(patch.title && { title: patch.title }),
        ...(patch.endsAt && { endsAt: new Date(patch.endsAt) }),
      },
      include: {
        contact: { select: { name: true, phone: true } },
        professional: { select: { name: true } },
      },
    });
    return this.toResponse(ev);
  }

  async remove(tenantId: string, id: string) {
    await this.findOne(tenantId, id);
    await this.prisma.event.update({ where: { id }, data: { status: 'cancelled' } });
    return { id };
  }

  private toResponse(ev: {
    id: string;
    title: string;
    type: string | null;
    startsAt: Date;
    endsAt: Date | null;
    status: string;
    metadata: unknown;
    contact: { name: string; phone: string | null } | null;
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
      contactName: ev.contact?.name ?? null,
      contactPhone: ev.contact?.phone ?? null,
      professionalName: ev.professional?.name ?? null,
      notes: (meta.notes as string) ?? null,
    };
  }
}
