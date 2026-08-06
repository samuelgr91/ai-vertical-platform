import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';

const OAUTH_STATE_TTL_MS = 10 * 60_000;

export interface CalendarOAuthOwner {
  tenantId: string;
  professionalId?: string;
}

@Injectable()
export class CalendarOAuthStateService {
  constructor(private readonly prisma: PrismaService) {}

  async create(owner: CalendarOAuthOwner): Promise<string> {
    if (owner.professionalId) {
      const professional = await this.prisma.professional.findFirst({
        where: { id: owner.professionalId, tenantId: owner.tenantId },
        select: { id: true },
      });
      if (!professional)
        throw new NotFoundException('Profissional não encontrado');
    }
    const raw = randomBytes(32).toString('base64url');
    await this.prisma.googleCalendarOAuthState.create({
      data: {
        stateHash: stateHash(raw),
        tenantId: owner.tenantId,
        professionalId: owner.professionalId ?? null,
        expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
      },
    });
    return raw;
  }

  async validate(raw: string): Promise<CalendarOAuthOwner> {
    if (!raw) throw new BadRequestException('OAuth state ausente');
    const row = await this.prisma.googleCalendarOAuthState.findFirst({
      where: {
        stateHash: stateHash(raw),
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { tenantId: true, professionalId: true },
    });
    if (!row) throw new BadRequestException('OAuth state inválido ou expirado');
    return {
      tenantId: row.tenantId,
      professionalId: row.professionalId ?? undefined,
    };
  }

  async consume(raw: string): Promise<void> {
    const consumed = await this.prisma.googleCalendarOAuthState.updateMany({
      where: {
        stateHash: stateHash(raw),
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { consumedAt: new Date() },
    });
    if (consumed.count !== 1) {
      throw new BadRequestException('OAuth state já utilizado ou expirado');
    }
  }
}

function stateHash(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}
