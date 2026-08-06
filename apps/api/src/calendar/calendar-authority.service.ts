import {
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { CalendarScheduleLockService } from './calendar-schedule-lock.service';
import { CalendarService } from './calendar.service';

export interface CalendarAuthorityContext {
  connected: boolean;
  calendarId?: string;
}

@Injectable()
export class CalendarAuthorityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calendar: CalendarService,
    private readonly locks: CalendarScheduleLockService,
  ) {}

  async withAuthority<T>(
    input: {
      tenantId: string;
      professionalId?: string;
      startsAt: Date;
    },
    work: (context: CalendarAuthorityContext) => Promise<T>,
  ): Promise<T> {
    const connected = await this.calendar.shouldMirrorToGoogle(
      input.tenantId,
      input.professionalId,
    );
    if (!connected) return work({ connected: false });

    const connection = await this.calendar.getConnectionFor(
      input.tenantId,
      input.professionalId,
    );
    const ownerId = input.professionalId ?? 'tenant-default';
    return this.locks.withLock(
      {
        tenantId: input.tenantId,
        ownerId,
        calendarId: connection.calendarId,
        date: brtDate(input.startsAt),
      },
      () => work({ connected: true, calendarId: connection.calendarId }),
    );
  }

  async assertIntervalAvailable(input: {
    tenantId: string;
    professionalId?: string;
    startsAt: Date;
    endsAt: Date;
    ignoreLocalEventIds?: string[];
    ignoreGoogleEventIds?: string[];
  }): Promise<void> {
    if (input.endsAt.getTime() <= input.startsAt.getTime()) {
      throw new ConflictException('Intervalo de agenda inválido.');
    }
    await this.assertLocalIntervalAvailable(input);

    if (
      !(await this.calendar.shouldMirrorToGoogle(
        input.tenantId,
        input.professionalId,
      ))
    ) {
      return;
    }
    try {
      const busy = await this.calendar.getBusyIntervalsFor(
        input.tenantId,
        input.startsAt.toISOString(),
        input.endsAt.toISOString(),
        input.professionalId,
      );
      const ignored = new Set(input.ignoreGoogleEventIds ?? []);
      const overlap = busy.some(
        (interval) =>
          !ignored.has(interval.googleEventId) &&
          input.startsAt.getTime() < Date.parse(interval.endsAt) &&
          input.endsAt.getTime() > Date.parse(interval.startsAt),
      );
      if (overlap) {
        throw new ConflictException({
          code: 'GOOGLE_CALENDAR_SLOT_BUSY',
          message: 'O horário está ocupado na agenda do Google.',
        });
      }
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      throw new ServiceUnavailableException({
        code: 'GOOGLE_CALENDAR_UNAVAILABLE',
        message: 'Não foi possível validar a agenda do Google.',
      });
    }
  }

  async lockAndAssertLocalIntervalAvailable(
    tx: Prisma.TransactionClient,
    input: {
      tenantId: string;
      professionalId?: string;
      startsAt: Date;
      endsAt: Date;
      ignoreLocalEventIds?: string[];
    },
  ): Promise<void> {
    const owner = input.professionalId ?? 'tenant-default';
    const key = `calendar-day:${input.tenantId}:${owner}:${brtDate(input.startsAt)}`;
    // pg_advisory_xact_lock returns PostgreSQL `void`, which Prisma's pg
    // adapter cannot deserialize. Calling it in FROM still acquires the
    // transaction-scoped lock while exposing only a supported integer column.
    await tx.$queryRaw<Array<{ locked: number }>>(Prisma.sql`
      SELECT 1::int AS locked
      FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))
    `);
    await this.assertLocalIntervalAvailable(input, tx);
  }

  private async assertLocalIntervalAvailable(
    input: {
      tenantId: string;
      professionalId?: string;
      startsAt: Date;
      endsAt: Date;
      ignoreLocalEventIds?: string[];
    },
    db: PrismaService | Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const dayStart = new Date(`${brtDate(input.startsAt)}T00:00:00-03:00`);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60_000);
    const candidates = await db.event.findMany({
      where: {
        tenantId: input.tenantId,
        professionalId: input.professionalId ?? null,
        status: { not: 'cancelled' },
        startsAt: { lt: dayEnd },
        OR: [
          { endsAt: { gt: dayStart } },
          { endsAt: null, startsAt: { gte: dayStart } },
        ],
        ...(input.ignoreLocalEventIds?.length
          ? { id: { notIn: input.ignoreLocalEventIds } }
          : {}),
      },
      select: {
        startsAt: true,
        endsAt: true,
        status: true,
        reservedUntil: true,
      },
    });
    const now = Date.now();
    const overlap = candidates.some((event) => {
      if (
        event.status === 'reserved' &&
        (!event.reservedUntil || event.reservedUntil.getTime() <= now)
      ) {
        return false;
      }
      const end =
        event.endsAt ?? new Date(event.startsAt.getTime() + 30 * 60_000);
      return (
        input.startsAt.getTime() < end.getTime() &&
        input.endsAt.getTime() > event.startsAt.getTime()
      );
    });
    if (overlap) {
      throw new ConflictException({
        code: 'LOCAL_CALENDAR_SLOT_BUSY',
        message: 'O horário já está ocupado ou pré-reservado.',
      });
    }
  }
}

function brtDate(value: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value);
}
