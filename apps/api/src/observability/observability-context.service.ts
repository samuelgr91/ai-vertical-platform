import { Injectable } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import type { ObservabilityContext } from './observability.types';

const CORRELATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function nonZeroHex(value: string): boolean {
  return /[1-9a-f]/.test(value);
}

export function validCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && CORRELATION_ID.test(value);
}

export function parseTraceparent(
  value: unknown,
): { traceId: string; parentSpanId: string } | null {
  if (typeof value !== 'string') return null;
  const match = TRACEPARENT.exec(value.toLowerCase());
  if (
    !match ||
    !TRACE_ID.test(match[1]) ||
    !SPAN_ID.test(match[2]) ||
    !nonZeroHex(match[1]) ||
    !nonZeroHex(match[2])
  ) {
    return null;
  }
  return { traceId: match[1], parentSpanId: match[2] };
}

@Injectable()
export class ObservabilityContextService {
  private readonly storage = new AsyncLocalStorage<ObservabilityContext>();

  createRoot(
    service: ObservabilityContext['service'],
    incoming: {
      correlationId?: unknown;
      requestId?: unknown;
      traceparent?: unknown;
    } = {},
  ): ObservabilityContext {
    const parent = parseTraceparent(incoming.traceparent);
    return {
      service,
      correlationId: validCorrelationId(incoming.correlationId)
        ? incoming.correlationId
        : randomUUID(),
      traceId: parent?.traceId ?? randomHex(16),
      spanId: randomHex(8),
      ...(validCorrelationId(incoming.requestId)
        ? { requestId: incoming.requestId }
        : {}),
    };
  }

  run<T>(context: ObservabilityContext, fn: () => T): T {
    return this.storage.run(context, fn);
  }

  current(): ObservabilityContext | undefined {
    return this.storage.getStore();
  }

  /**
   * Enriches only the current asynchronous execution. This is what lets the
   * worker start with a Bull job and add the authoritative PostgreSQL ids
   * without leaking them into another concurrently processed conversation.
   */
  enrich(values: Partial<ObservabilityContext>): void {
    const current = this.storage.getStore();
    if (!current) return;
    Object.assign(current, values);
  }

  snapshot(
    service: ObservabilityContext['service'] = 'core-api',
  ): ObservabilityContext {
    return { ...(this.current() ?? this.createRoot(service)) };
  }

  /**
   * W3C trace-context plus stable application correlation headers. A new
   * child span is created for each outbound hop while the trace id remains
   * stable across NestJS -> FastAPI -> NestJS.
   */
  outboundHeaders(): Record<string, string> {
    const context = this.snapshot();
    const childSpanId = randomHex(8);
    const headers: Record<string, string> = {
      'x-correlation-id': context.correlationId,
      traceparent: `00-${context.traceId}-${childSpanId}-01`,
    };
    if (context.requestId) headers['x-request-id'] = context.requestId;
    if (context.messageId) headers['x-message-id'] = context.messageId;
    if (context.conversationId)
      headers['x-conversation-id'] = context.conversationId;
    if (context.jobId) headers['x-job-id'] = context.jobId;
    return headers;
  }

  traceparent(): string {
    const context = this.snapshot();
    return `00-${context.traceId}-${context.spanId}-01`;
  }
}
