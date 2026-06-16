import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class StudentProfilesService {
  constructor(private readonly prisma: PrismaService) {}

  async findByContact(tenantId: string, contactId: string) {
    const profile = await this.prisma.studentProfile.findFirst({
      where: { tenantId, contactId },
    });
    if (!profile) throw new NotFoundException('Perfil de aluno não encontrado');
    return profile;
  }

  async create(tenantId: string, contactId: string) {
    return this.prisma.studentProfile.create({
      data: { tenantId, contactId, cefrLevel: 'A1', learningGoals: [], weaknesses: [] },
    });
  }

  async update(
    tenantId: string,
    contactId: string,
    patch: { cefrLevel?: string; weaknesses?: string[]; learningGoals?: string[] },
  ) {
    const existing = await this.prisma.studentProfile.findFirst({ where: { tenantId, contactId } });
    if (!existing) {
      return this.prisma.studentProfile.create({
        data: {
          tenantId,
          contactId,
          cefrLevel: patch.cefrLevel ?? 'A1',
          learningGoals: patch.learningGoals ?? [],
          weaknesses: patch.weaknesses ?? [],
        },
      });
    }
    return this.prisma.studentProfile.update({
      where: { id: existing.id },
      data: {
        ...(patch.cefrLevel && { cefrLevel: patch.cefrLevel }),
        ...(patch.weaknesses && { weaknesses: patch.weaknesses }),
        ...(patch.learningGoals && { learningGoals: patch.learningGoals }),
      },
    });
  }

  async recordSession(
    tenantId: string,
    contactId: string,
    body: { sessionNotes?: string; minutesSpent?: number },
  ) {
    const existing = await this.prisma.studentProfile.findFirst({ where: { tenantId, contactId } });
    if (!existing) {
      return this.prisma.studentProfile.create({
        data: {
          tenantId,
          contactId,
          cefrLevel: 'A1',
          learningGoals: [],
          weaknesses: [],
          sessionsCount: 1,
          totalMinutes: body.minutesSpent ?? 5,
          lastSessionAt: new Date(),
          notes: body.sessionNotes,
        },
      });
    }
    return this.prisma.studentProfile.update({
      where: { id: existing.id },
      data: {
        sessionsCount: { increment: 1 },
        totalMinutes: { increment: body.minutesSpent ?? 5 },
        lastSessionAt: new Date(),
        ...(body.sessionNotes && { notes: body.sessionNotes }),
      },
    });
  }
}
