import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface SaveStudioProjectDto {
  title: string;
  sourceType?: string;
  sourceRef?: string | null;
  videoUrl?: string | null;
  durationSec?: number | null;
  trimStartSec?: number | null;
  trimEndSec?: number | null;
  segments: unknown;
  styleConfig?: unknown;
  metadata?: unknown;
  contactId?: string | null;
}

@Injectable()
export class StudioProjectsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(tenantId: string) {
    return this.prisma.studioProject.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        title: true,
        sourceType: true,
        sourceRef: true,
        videoUrl: true,
        durationSec: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async findOne(tenantId: string, id: string) {
    const project = await this.prisma.studioProject.findFirst({
      where: { id, tenantId },
    });
    if (!project) throw new NotFoundException('Projeto do Studio não encontrado');
    return project;
  }

  async create(tenantId: string, body: SaveStudioProjectDto) {
    return this.prisma.studioProject.create({
      data: {
        tenantId,
        contactId: body.contactId ?? null,
        title: body.title,
        sourceType: body.sourceType ?? 'file',
        sourceRef: body.sourceRef ?? null,
        videoUrl: body.videoUrl ?? null,
        durationSec: body.durationSec ?? null,
        trimStartSec: body.trimStartSec ?? null,
        trimEndSec: body.trimEndSec ?? null,
        segments: (body.segments ?? []) as any,
        styleConfig: (body.styleConfig ?? null) as any,
        metadata: (body.metadata ?? null) as any,
      },
    });
  }

  async remove(tenantId: string, id: string) {
    const existing = await this.prisma.studioProject.findFirst({ where: { id, tenantId } });
    if (!existing) throw new NotFoundException('Projeto do Studio não encontrado');
    await this.prisma.studioProject.delete({ where: { id } });
    return { ok: true };
  }
}
