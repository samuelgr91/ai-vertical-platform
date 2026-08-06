import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { HealthService } from '../health/health.service';
import { sanitizeObservabilityAttributes } from '../observability/observability-redaction';
import { PrismaService } from '../prisma/prisma.service';
import { AgentQueueService } from '../queue/agent-queue.service';
import {
  OperationsEventsQueryDto,
  OperationsRangeQueryDto,
} from './dto/operations-query.dto';

const DEFAULT_RANGE_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_MS = 90 * 24 * 60 * 60 * 1000;
const GOOGLE_SYNC_TARGET_MS = 30_000;
const GOOGLE_SYNC_FALLBACK_MS = 60_000;

type CountRow<T extends string> = { key: T | null; count: number };

interface DurationAggregate {
  total: bigint;
  average: number | null;
  p50: number | null;
  p95: number | null;
}

@Injectable()
export class OperationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly health: HealthService,
    private readonly agentQueue: AgentQueueService,
  ) {}

  async overview(tenantId: string, query: OperationsRangeQueryDto) {
    const range = this.resolveRange(query);
    const whereCreated = { gte: range.from, lte: range.to };
    const whereUpdated = { gte: range.from, lte: range.to };

    const [
      readiness,
      queue,
      processingGroups,
      deliveryGroups,
      outboxGroups,
      rescheduleGroups,
      outcomeGroups,
      durations,
      activeHandoffs,
      openCalendarConflicts,
      ambiguousDeliveries,
      staleReschedules,
      googleConnections,
      calendarMutationGroups,
      calendarNoticeGroups,
      externalBusyBlocks,
      pendingCalendarCompensations,
    ] = await Promise.all([
      this.health.readiness(),
      this.queueSnapshot(),
      this.prisma.message.groupBy({
        by: ['processingStatus'],
        where: {
          conversation: { tenantId },
          processingStatus: { not: null },
          createdAt: whereCreated,
        },
        _count: { _all: true },
      }),
      this.prisma.outboundMessageDelivery.groupBy({
        by: ['status'],
        where: {
          message: { conversation: { tenantId } },
          updatedAt: whereUpdated,
        },
        _count: { _all: true },
      }),
      this.prisma.calendarOutboxCommand.groupBy({
        by: ['status'],
        where: { tenantId, updatedAt: whereUpdated },
        _count: { _all: true },
      }),
      this.prisma.eventReschedule.groupBy({
        by: ['status'],
        where: { tenantId, updatedAt: whereUpdated },
        _count: { _all: true },
      }),
      this.prisma.agentObservabilityEvent.groupBy({
        by: ['outcome'],
        where: { tenantId, createdAt: whereCreated },
        _count: { _all: true },
      }),
      this.durationAggregates(tenantId, range.from, range.to),
      this.prisma.conversation.count({
        where: { tenantId, needsHandoff: true },
      }),
      this.prisma.calendarSyncConflict.count({
        where: { tenantId, status: 'OPEN' },
      }),
      this.prisma.outboundMessageDelivery.count({
        where: {
          status: 'AMBIGUOUS',
          message: { conversation: { tenantId } },
        },
      }),
      this.prisma.eventReschedule.count({
        where: {
          tenantId,
          status: 'PENDING',
          expiresAt: { lt: new Date() },
        },
      }),
      this.prisma.googleCalendarConnection.findMany({
        where: { tenantId, status: { not: 'DISCONNECTED' } },
        select: {
          status: true,
          lastSyncedAt: true,
          watchExpiresAt: true,
        },
      }),
      this.prisma.calendarMutationAttempt.groupBy({
        by: ['status'],
        where: { tenantId, updatedAt: whereUpdated },
        _count: { _all: true },
      }),
      this.prisma.calendarPatientNotice.groupBy({
        by: ['type'],
        where: { tenantId, occurredAt: whereCreated },
        _count: { _all: true },
      }),
      this.prisma.googleCalendarRemoteEvent.count({
        where: {
          tenantId,
          source: 'EXTERNAL',
          blocking: true,
          deletedAt: null,
          status: { not: 'cancelled' },
          endsAt: { gt: new Date() },
        },
      }),
      this.prisma.calendarMutationAttempt.count({
        where: { tenantId, status: 'COMPENSATION_PENDING' },
      }),
    ]);

    const processing = this.toCountMap(
      processingGroups.map((row) => ({
        key: row.processingStatus,
        count: row._count._all,
      })),
    );
    const deliveries = this.toCountMap(
      deliveryGroups.map((row) => ({
        key: row.status,
        count: row._count._all,
      })),
    );
    const calendarOutbox = this.toCountMap(
      outboxGroups.map((row) => ({
        key: row.status,
        count: row._count._all,
      })),
    );
    const reschedules = this.toCountMap(
      rescheduleGroups.map((row) => ({
        key: row.status,
        count: row._count._all,
      })),
    );
    const outcomes = this.toCountMap(
      outcomeGroups.map((row) => ({
        key: row.outcome,
        count: row._count._all,
      })),
    );
    const connectionStatuses = googleConnections.reduce<Record<string, number>>(
      (counts, connection) => {
        counts[connection.status] = (counts[connection.status] ?? 0) + 1;
        return counts;
      },
      {},
    );
    const calendarMutations = this.toCountMap(
      calendarMutationGroups.map((row) => ({
        key: row.status,
        count: row._count._all,
      })),
    );
    const calendarNotices = this.toCountMap(
      calendarNoticeGroups.map((row) => ({
        key: row.type,
        count: row._count._all,
      })),
    );
    const nowMs = Date.now();
    const staleGoogleConnections = googleConnections.filter(
      (connection) =>
        connection.status !== 'ACTIVE' ||
        !connection.lastSyncedAt ||
        nowMs - connection.lastSyncedAt.getTime() > GOOGLE_SYNC_FALLBACK_MS,
    ).length;
    const activeWatchChannels = googleConnections.filter(
      (connection) =>
        connection.watchExpiresAt &&
        connection.watchExpiresAt.getTime() > nowMs,
    ).length;
    const syncLags = googleConnections
      .map((connection) =>
        connection.lastSyncedAt
          ? Math.max(0, nowMs - connection.lastSyncedAt.getTime())
          : null,
      )
      .filter((lag): lag is number => lag !== null);
    const totalOutcomes = Object.values(outcomes).reduce(
      (sum, count) => sum + count,
      0,
    );
    const successfulOutcomes = (outcomes.success ?? 0) + (outcomes.replay ?? 0);

    return {
      generatedAt: new Date().toISOString(),
      range: {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      },
      readiness,
      queue,
      processing: {
        total: this.total(processing),
        byStatus: processing,
      },
      deliveries: {
        total: this.total(deliveries),
        byStatus: deliveries,
      },
      calendar: {
        outbox: {
          total: this.total(calendarOutbox),
          byStatus: calendarOutbox,
        },
        openConflicts: openCalendarConflicts,
        googleAuthority: {
          targetLatencyMs: GOOGLE_SYNC_TARGET_MS,
          fallbackPollMs: GOOGLE_SYNC_FALLBACK_MS,
          connections: {
            total: googleConnections.length,
            byStatus: connectionStatuses,
            stale: staleGoogleConnections,
            activeWatchChannels,
            maxObservedLagMs:
              syncLags.length === 0 ? null : Math.max(...syncLags),
          },
          externalBusyBlocks,
          mutations: {
            total: this.total(calendarMutations),
            byStatus: calendarMutations,
          },
          patientNotices: {
            total: this.total(calendarNotices),
            byType: calendarNotices,
          },
        },
      },
      reschedules: {
        total: this.total(reschedules),
        byStatus: reschedules,
      },
      observability: {
        total: totalOutcomes,
        byOutcome: outcomes,
        successRate:
          totalOutcomes === 0
            ? null
            : Math.round((successfulOutcomes / totalOutcomes) * 10_000) / 100,
        durationMs: durations,
      },
      incidents: {
        activeHandoffs,
        failedMessages: processing.FAILED ?? 0,
        enqueueFailures: processing.ENQUEUE_FAILED ?? 0,
        ambiguousDeliveries,
        failedCalendarCommands: calendarOutbox.FAILED ?? 0,
        calendarConflicts: openCalendarConflicts,
        staleGoogleConnections,
        pendingCalendarCompensations,
        expiredPendingReschedules: staleReschedules,
      },
    };
  }

  async events(tenantId: string, query: OperationsEventsQueryDto) {
    const range = this.resolveRange(query);
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;
    const where: Prisma.AgentObservabilityEventWhereInput = {
      tenantId,
      createdAt: { gte: range.from, lte: range.to },
      ...(query.stage ? { stage: query.stage } : {}),
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.eventCode ? { eventCode: query.eventCode } : {}),
      ...(query.correlationId ? { correlationId: query.correlationId } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.agentObservabilityEvent.count({ where }),
      this.prisma.agentObservabilityEvent.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          conversationId: true,
          messageId: true,
          correlationId: true,
          requestId: true,
          jobId: true,
          traceId: true,
          eventCode: true,
          stage: true,
          outcome: true,
          errorCode: true,
          vertical: true,
          durationMs: true,
          attributes: true,
          createdAt: true,
        },
      }),
    ]);

    return {
      data: rows.map((row) => ({
        ...row,
        attributes:
          sanitizeObservabilityAttributes(
            row.attributes && typeof row.attributes === 'object'
              ? (row.attributes as Record<string, unknown>)
              : undefined,
          ) ?? null,
        createdAt: row.createdAt.toISOString(),
      })),
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
      range: {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      },
    };
  }

  private resolveRange(query: OperationsRangeQueryDto): {
    from: Date;
    to: Date;
  } {
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from
      ? new Date(query.from)
      : new Date(to.getTime() - DEFAULT_RANGE_MS);
    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime()) ||
      from >= to
    ) {
      throw new BadRequestException({
        code: 'INVALID_OPERATIONS_RANGE',
        message: 'O intervalo operacional precisa ter from anterior a to.',
      });
    }
    if (to.getTime() - from.getTime() > MAX_RANGE_MS) {
      throw new BadRequestException({
        code: 'OPERATIONS_RANGE_TOO_LARGE',
        message: 'O intervalo operacional máximo é de 90 dias.',
      });
    }
    return { from, to };
  }

  private async queueSnapshot() {
    try {
      const queue = this.agentQueue.getQueue();
      const counts = await queue.getJobCounts(
        'waiting',
        'active',
        'delayed',
        'failed',
        'completed',
        'prioritized',
      );
      return {
        status: 'available' as const,
        name: queue.name,
        counts,
      };
    } catch {
      return {
        status: 'unavailable' as const,
        name: null,
        counts: {
          waiting: 0,
          active: 0,
          delayed: 0,
          failed: 0,
          completed: 0,
          prioritized: 0,
        },
      };
    }
  }

  private async durationAggregates(
    tenantId: string,
    from: Date,
    to: Date,
  ): Promise<{
    count: number;
    average: number | null;
    p50: number | null;
    p95: number | null;
  }> {
    const rows = await this.prisma.$queryRaw<DurationAggregate[]>(Prisma.sql`
      SELECT
        COUNT(*)::bigint AS total,
        AVG("durationMs")::float8 AS average,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY "durationMs")::float8 AS p50,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY "durationMs")::float8 AS p95
      FROM agent_observability_events
      WHERE "tenantId" = ${tenantId}::uuid
        AND "createdAt" >= ${from}
        AND "createdAt" <= ${to}
        AND "durationMs" IS NOT NULL
    `);
    const row = rows[0];
    return {
      count: Number(row?.total ?? 0),
      average: this.roundOrNull(row?.average),
      p50: this.roundOrNull(row?.p50),
      p95: this.roundOrNull(row?.p95),
    };
  }

  private roundOrNull(value: number | null | undefined): number | null {
    return value == null ? null : Math.round(value);
  }

  private toCountMap<T extends string>(
    rows: CountRow<T>[],
  ): Record<string, number> {
    return Object.fromEntries(
      rows
        .filter((row): row is { key: T; count: number } => row.key !== null)
        .map((row) => [row.key, row.count]),
    );
  }

  private total(counts: Record<string, number>): number {
    return Object.values(counts).reduce((sum, count) => sum + count, 0);
  }
}
