import { Injectable, Logger } from '@nestjs/common';
import { ObservabilityContextService } from './observability-context.service';
import { sanitizeObservabilityAttributes } from './observability-redaction';
import type {
  ObservabilityOutcome,
  OperationalEvent,
} from './observability.types';

export type StructuredLogLevel = 'log' | 'warn' | 'error';

@Injectable()
export class StructuredLoggerService {
  private readonly logger = new Logger('Observability');

  constructor(private readonly context: ObservabilityContextService) {}

  format(
    level: StructuredLogLevel,
    event: OperationalEvent,
  ): Record<string, unknown> {
    const active = this.context.snapshot();
    return {
      timestamp: new Date().toISOString(),
      level,
      service: active.service,
      eventCode: event.eventCode,
      stage: event.stage,
      outcome: event.outcome,
      correlationId: event.correlationId ?? active.correlationId,
      traceId: event.traceId ?? active.traceId,
      ...((event.requestId ?? active.requestId)
        ? { requestId: event.requestId ?? active.requestId }
        : {}),
      ...((event.messageId ?? active.messageId)
        ? { messageId: event.messageId ?? active.messageId }
        : {}),
      ...((event.conversationId ?? active.conversationId)
        ? {
            conversationId: event.conversationId ?? active.conversationId,
          }
        : {}),
      ...((event.jobId ?? active.jobId)
        ? { jobId: event.jobId ?? active.jobId }
        : {}),
      ...((event.tenantId ?? active.tenantId)
        ? { tenantId: event.tenantId ?? active.tenantId }
        : {}),
      ...((event.vertical ?? active.vertical)
        ? { vertical: event.vertical ?? active.vertical }
        : {}),
      ...(event.errorCode ? { errorCode: event.errorCode } : {}),
      ...(typeof event.durationMs === 'number'
        ? { durationMs: Math.max(0, Math.round(event.durationMs)) }
        : {}),
      ...(sanitizeObservabilityAttributes(event.attributes)
        ? { attributes: sanitizeObservabilityAttributes(event.attributes) }
        : {}),
    };
  }

  write(level: StructuredLogLevel, event: OperationalEvent): void {
    const payload = JSON.stringify(this.format(level, event));
    this.logger[level](payload);
  }

  info(
    eventCode: string,
    stage: string,
    outcome: ObservabilityOutcome,
    extra: Omit<OperationalEvent, 'eventCode' | 'stage' | 'outcome'> = {},
  ): void {
    this.write('log', { eventCode, stage, outcome, ...extra });
  }

  warn(
    eventCode: string,
    stage: string,
    outcome: ObservabilityOutcome,
    extra: Omit<OperationalEvent, 'eventCode' | 'stage' | 'outcome'> = {},
  ): void {
    this.write('warn', { eventCode, stage, outcome, ...extra });
  }

  error(
    eventCode: string,
    stage: string,
    errorCode: string,
    extra: Omit<
      OperationalEvent,
      'eventCode' | 'stage' | 'outcome' | 'errorCode'
    > = {},
  ): void {
    this.write('error', {
      eventCode,
      stage,
      outcome: 'failure',
      errorCode,
      ...extra,
    });
  }
}
