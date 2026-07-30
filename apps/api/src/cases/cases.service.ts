import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateCaseDto } from './dto/create-case.dto';
import { UpdateCaseDto } from './dto/update-case.dto';

@Injectable()
export class CasesService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(tenantId: string) {
    const cases = await this.prisma.caseRecord.findMany({
      where: { tenantId },
      include: { contact: { select: { name: true } } },
      orderBy: { updatedAt: 'desc' },
    });
    return cases.map((item) => this.toResponse(item));
  }

  async findOne(tenantId: string, id: string) {
    const c = await this.prisma.caseRecord.findFirst({
      where: { id, tenantId },
      include: { contact: { select: { name: true } } },
    });
    if (!c) throw new NotFoundException('Caso não encontrado');
    return this.toResponse(c);
  }

  async create(tenantId: string, dto: CreateCaseDto) {
    const c = await this.prisma.caseRecord.create({
      data: {
        tenantId,
        title: dto.title,
        contactId: dto.contactId,
        status: dto.status ?? 'open',
        metadata: {
          priority: dto.priority ?? 'medium',
          assignee: dto.assignee ?? '',
        },
      },
      include: { contact: { select: { name: true } } },
    });
    return this.toResponse(c);
  }

  async update(tenantId: string, id: string, dto: UpdateCaseDto) {
    await this.findOne(tenantId, id);
    const existing = await this.prisma.caseRecord.findUnique({ where: { id } });
    const existingMeta = (existing?.metadata ?? {}) as Record<string, unknown>;

    const c = await this.prisma.caseRecord.update({
      where: { id },
      data: {
        title: dto.title,
        contactId: dto.contactId,
        status: dto.status,
        metadata: {
          ...existingMeta,
          ...(dto.priority !== undefined && { priority: dto.priority }),
          ...(dto.assignee !== undefined && { assignee: dto.assignee }),
        },
      },
      include: { contact: { select: { name: true } } },
    });
    return this.toResponse(c);
  }

  async remove(tenantId: string, id: string) {
    await this.findOne(tenantId, id);
    await this.prisma.caseRecord.delete({ where: { id } });
    return { id };
  }

  private toResponse(c: {
    id: string;
    title: string;
    status: string;
    metadata: unknown;
    updatedAt: Date;
    contact: { name: string } | null;
  }) {
    const meta = (c.metadata ?? {}) as Record<string, unknown>;
    return {
      id: c.id,
      title: c.title,
      contactName: c.contact?.name ?? '',
      status: c.status as 'open' | 'in_progress' | 'waiting' | 'closed',
      assignee: (meta.assignee as string) ?? '',
      priority: (meta.priority as 'low' | 'medium' | 'high') ?? 'medium',
      updatedAt: c.updatedAt.toISOString(),
    };
  }
}
