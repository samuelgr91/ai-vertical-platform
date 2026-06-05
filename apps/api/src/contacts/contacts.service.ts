import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateContactDto } from './dto/create-contact.dto';
import { UpdateContactDto } from './dto/update-contact.dto';

@Injectable()
export class ContactsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(tenantId: string) {
    const contacts = await this.prisma.contact.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
    });
    return contacts.map(this.toResponse);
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
