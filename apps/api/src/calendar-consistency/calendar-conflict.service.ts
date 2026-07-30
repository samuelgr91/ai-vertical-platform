import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import {
  CalendarConflictStatus,
  CalendarConflictType,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { calendarConflictFingerprint } from './calendar-consistency.helpers';

type ConflictDb = PrismaService | Prisma.TransactionClient;

export interface RecordCalendarConflictInput {
  tenantId: string;
  eventId: string;
  type: CalendarConflictType;
  localStartsAt?: Date | null;
  remoteStartsAt?: Date | null;
  competingEventId?: string | null;
  resolution?: 'pending_review' | 'accepted_remote_change';
}

@Injectable()
export class CalendarConflictService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    input: RecordCalendarConflictInput,
    db: ConflictDb = this.prisma,
  ): Promise<void> {
    const now = new Date();
    const fingerprint = calendarConflictFingerprint(input);
    const resolved = input.resolution === 'accepted_remote_change';
    await db.calendarSyncConflict.upsert({
      where: {
        tenantId_eventId_fingerprint: {
          tenantId: input.tenantId,
          eventId: input.eventId,
          fingerprint,
        },
      },
      create: {
        tenantId: input.tenantId,
        eventId: input.eventId,
        type: input.type,
        fingerprint,
        status: resolved
          ? CalendarConflictStatus.RESOLVED
          : CalendarConflictStatus.OPEN,
        localStartsAt: input.localStartsAt ?? null,
        remoteStartsAt: input.remoteStartsAt ?? null,
        details: {
          resolution: input.resolution ?? 'pending_review',
          ...(input.competingEventId
            ? { competingEventId: input.competingEventId }
            : {}),
        },
        lastDetectedAt: now,
        resolvedAt: resolved ? now : null,
      },
      update: {
        status: resolved
          ? CalendarConflictStatus.RESOLVED
          : CalendarConflictStatus.OPEN,
        localStartsAt: input.localStartsAt ?? null,
        remoteStartsAt: input.remoteStartsAt ?? null,
        details: {
          resolution: input.resolution ?? 'pending_review',
          ...(input.competingEventId
            ? { competingEventId: input.competingEventId }
            : {}),
        },
        lastDetectedAt: now,
        resolvedAt: resolved ? now : null,
      },
    });
  }

  async resolveOpen(
    tenantId: string,
    eventId: string,
    db: ConflictDb = this.prisma,
  ): Promise<void> {
    await db.calendarSyncConflict.updateMany({
      where: {
        tenantId,
        eventId,
        status: CalendarConflictStatus.OPEN,
      },
      data: {
        status: CalendarConflictStatus.RESOLVED,
        resolvedAt: new Date(),
      },
    });
  }
}
