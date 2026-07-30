import { Injectable, NotFoundException } from '@nestjs/common';
import { AiServiceService } from '../ai-service/ai-service.service';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class SharedDocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly aiService: AiServiceService,
  ) {}

  async list() {
    return this.prisma.sharedDocument.findMany({
      where: { isCurrent: true },
      orderBy: { name: 'asc' },
    });
  }

  async triggerIndex(id: string) {
    const doc = await this.prisma.sharedDocument.findFirst({
      where: { id, isCurrent: true, status: { not: 'ARCHIVED' } },
    });
    if (!doc) throw new NotFoundException('Documento não encontrado');
    await this.prisma.sharedDocument.update({
      where: { id },
      data: { status: 'PROCESSING' },
    });
    return {
      id,
      status: 'PROCESSING',
      message: 'Indexação iniciada. Consulte o status em breve.',
    };
  }
}
