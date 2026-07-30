import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateContactDto } from './dto/create-contact.dto';
import { UpdateContactDto } from './dto/update-contact.dto';

@Injectable()
export class ContactsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(tenantId: string, search?: string) {
    const contacts = await this.prisma.contact.findMany({
      where: {
        tenantId,
        ...(search && { name: { contains: search, mode: 'insensitive' } }),
      },
      orderBy: { createdAt: 'desc' },
    });
    return contacts.map((contact) => this.toResponse(contact));
  }

  async findOne(tenantId: string, id: string) {
    const contact = await this.prisma.contact.findFirst({
      where: { id, tenantId },
    });
    if (!contact) throw new NotFoundException('Contato não encontrado');
    return this.toResponse(contact);
  }

  async create(tenantId: string, dto: CreateContactDto) {
    const contact = await this.prisma.contact.create({
      data: {
        tenantId,
        name: dto.name,
        email: dto.email,
        phone: dto.phone,
        documentNumber: dto.documentNumber,
        metadata: dto.tags ? { tags: dto.tags } : undefined,
      },
    });
    return this.toResponse(contact);
  }

  async update(tenantId: string, id: string, dto: UpdateContactDto) {
    await this.findOne(tenantId, id);
    const contact = await this.prisma.contact.update({
      where: { id },
      data: {
        name: dto.name,
        email: dto.email,
        phone: dto.phone,
        documentNumber: dto.documentNumber,
        ...(dto.tags !== undefined && {
          metadata: { tags: dto.tags },
        }),
      },
    });
    return this.toResponse(contact);
  }

  async findProfile(tenantId: string, id: string) {
    const contact = await this.prisma.contact.findFirst({ where: { id, tenantId } });
    if (!contact) throw new NotFoundException('Contato não encontrado');

    const [cases, events, conversations, documents] = await Promise.all([
      this.prisma.caseRecord.findMany({
        where: { tenantId, contactId: id },
        orderBy: { updatedAt: 'desc' },
        take: 10,
      }),
      this.prisma.event.findMany({
        where: { tenantId, contactId: id, status: { not: 'cancelled' } },
        orderBy: { startsAt: 'asc' },
        take: 10,
      }),
      this.prisma.conversation.findMany({
        where: { tenantId, contactId: id },
        include: { _count: { select: { messages: true } } },
        orderBy: { updatedAt: 'desc' },
        take: 5,
      }),
      this.prisma.document.findMany({
        where: { tenantId, contactId: id },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ]);

    const meta = (contact.metadata ?? {}) as Record<string, unknown>;
    return {
      contact: {
        id: contact.id,
        name: contact.name,
        email: contact.email ?? '',
        phone: contact.phone ?? '',
        documentNumber: contact.documentNumber ?? '',
        tags: Array.isArray(meta.tags) ? (meta.tags as string[]) : [],
        createdAt: contact.createdAt.toISOString(),
        lastInteractionAt: (meta.lastInteractionAt as string | null) ?? null,
      },
      cases: cases.map((c) => {
        const m = (c.metadata ?? {}) as Record<string, unknown>;
        return { id: c.id, title: c.title, status: c.status, priority: (m.priority as string) ?? 'medium', updatedAt: c.updatedAt.toISOString() };
      }),
      events: events.map((e) => ({ id: e.id, title: e.title, type: e.type ?? 'consulta', startsAt: e.startsAt.toISOString(), status: e.status })),
      conversations: conversations.map((cv) => ({ id: cv.id, channel: cv.channel.toLowerCase(), status: cv.status, messageCount: cv._count.messages, updatedAt: cv.updatedAt.toISOString() })),
      documents: documents.map((d) => ({ id: d.id, title: d.title, documentType: d.documentType, status: d.status.toLowerCase(), createdAt: d.createdAt.toISOString() })),
    };
  }

  async remove(tenantId: string, id: string) {
    await this.findOne(tenantId, id);
    await this.prisma.contact.delete({ where: { id } });
    return { id };
  }

  private toResponse(contact: {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    documentNumber: string | null;
    metadata: unknown;
    createdAt: Date;
    updatedAt: Date;
  }) {
    const meta = (contact.metadata ?? {}) as Record<string, unknown>;
    return {
      id: contact.id,
      name: contact.name,
      email: contact.email ?? '',
      phone: contact.phone ?? '',
      documentNumber: contact.documentNumber ?? '',
      tags: Array.isArray(meta.tags) ? (meta.tags as string[]) : [],
      createdAt: contact.createdAt.toISOString(),
      lastInteractionAt: (meta.lastInteractionAt as string | null) ?? null,
    };
  }
}
