import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MetricsService } from './metrics.service';
import { ObservabilityContextService } from './observability-context.service';
import { sanitizeObservabilityAttributes } from './observability-redaction';
import type { OperationalEvent } from './observability.types';
import { StructuredLoggerService } from './structured-logger.service';

@Injectable()
export class ObservabilityEventService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly context: ObservabilityContextService,
    private readonly metrics: MetricsService,
    @Optional() private readonly structured?: StructuredLoggerService,
  ) {}

  async record(event: OperationalEvent): Promise<string | null> {
    const active = this.context.snapshot();
    const tenantId = event.tenantId ?? active.tenantId;
    if (!tenantId) {
      this.metrics.observeAuditWriteFailure();
      this.structured?.warn(
        'observability.event.skipped',
        'audit',
        'rejected',
        { errorCode: 'OBSERVABILITY_TENANT_MISSING' },
      );
      return null;
    }

    try {
      const row = await this.prisma.agentObservabilityEvent.create({
        data: {
          tenantId,
          conversationId:
            event.conversationId === null
              ? null
              : (event.conversationId ?? active.conversationId ?? null),
          messageId:
            event.messageId === null
              ? null
              : (event.messageId ?? active.messageId ?? null),
          correlationId: event.correlationId ?? active.correlationId,
          requestId: event.requestId ?? active.requestId ?? null,
          jobId: event.jobId ?? active.jobId ?? null,
          traceId: event.traceId ?? active.traceId,
          eventCode: event.eventCode.slice(0, 64),
          stage: event.stage.slice(0, 48),
          outcome: event.outcome.slice(0, 24),
          errorCode: event.errorCode?.slice(0, 64) ?? null,
          vertical: (event.vertical ?? active.vertical ?? null) as
            | Prisma.AgentObservabilityEventCreateInput['vertical']
            | undefined,
          durationMs:
            typeof event.durationMs === 'number'
              ? Math.max(0, Math.round(event.durationMs))
              : null,
          attributes:
            (sanitizeObservabilityAttributes(event.attributes) as
              | Prisma.InputJsonValue
              | undefined) ?? undefined,
        },
        select: { id: true },
      });
      return row.id;
    } catch {
      this.metrics.observeAuditWriteFailure();
      this.structured?.error(
        'observability.event.persist_failed',
        'audit',
        'OBSERVABILITY_PERSISTENCE_FAILED',
      );
      return null;
    }
  }

  async pruneOlderThan(days: number): Promise<number> {
    const before = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const result = await this.prisma.agentObservabilityEvent.deleteMany({
      where: { createdAt: { lt: before } },
    });
    return result.count;
  }
}
