export interface ObservabilityContext {
  service: 'core-api' | 'agent-worker';
  correlationId: string;
  traceId: string;
  spanId: string;
  requestId?: string;
  messageId?: string;
  conversationId?: string;
  jobId?: string;
  tenantId?: string;
  vertical?: string;
}

export type ObservabilityOutcome =
  | 'started'
  | 'success'
  | 'retry'
  | 'failure'
  | 'handoff'
  | 'replay'
  | 'rejected'
  | 'unavailable'
  | 'lost';

export interface OperationalEvent {
  eventCode: string;
  stage: string;
  outcome: ObservabilityOutcome;
  errorCode?: string | null;
  durationMs?: number | null;
  tenantId?: string;
  conversationId?: string | null;
  messageId?: string | null;
  requestId?: string | null;
  jobId?: string | null;
  correlationId?: string;
  traceId?: string;
  vertical?: string | null;
  attributes?: Record<string, unknown>;
}
