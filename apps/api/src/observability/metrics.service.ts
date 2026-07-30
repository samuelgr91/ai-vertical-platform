import { Injectable } from '@nestjs/common';
import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';

function label(value: string | null | undefined, fallback = 'none'): string {
  if (!value) return fallback;
  return value.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 64);
}

@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  private readonly httpRequests: Counter;
  private readonly httpDuration: Histogram;
  private readonly queueEnqueues: Counter;
  private readonly jobs: Counter;
  private readonly jobDuration: Histogram;
  private readonly retries: Counter;
  private readonly locks: Counter;
  private readonly lockWait: Histogram;
  private readonly aiRequests: Counter;
  private readonly aiDuration: Histogram;
  private readonly handoffs: Counter;
  private readonly stateMutations: Counter;
  private readonly dependencyReady: Gauge;
  private readonly queueDepth: Gauge;
  private readonly auditFailures: Counter;

  constructor() {
    this.registry.setDefaultLabels({ component: 'agent-platform' });
    collectDefaultMetrics({
      register: this.registry,
      prefix: 'ai_vertical_',
    });

    this.httpRequests = new Counter({
      name: 'ai_vertical_http_requests_total',
      help: 'HTTP requests by bounded route and status class.',
      labelNames: ['method', 'route', 'status_class'],
      registers: [this.registry],
    });
    this.httpDuration = new Histogram({
      name: 'ai_vertical_http_request_duration_seconds',
      help: 'HTTP request latency.',
      labelNames: ['method', 'route'],
      buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60],
      registers: [this.registry],
    });
    this.queueEnqueues = new Counter({
      name: 'ai_vertical_queue_enqueues_total',
      help: 'Inbound queue enqueue outcomes.',
      labelNames: ['outcome', 'error_code'],
      registers: [this.registry],
    });
    this.jobs = new Counter({
      name: 'ai_vertical_agent_jobs_total',
      help: 'Agent job outcomes.',
      labelNames: ['outcome', 'error_code', 'vertical'],
      registers: [this.registry],
    });
    this.jobDuration = new Histogram({
      name: 'ai_vertical_agent_job_duration_seconds',
      help: 'End-to-end worker attempt latency.',
      labelNames: ['outcome', 'vertical'],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30, 60, 120],
      registers: [this.registry],
    });
    this.retries = new Counter({
      name: 'ai_vertical_agent_retries_total',
      help: 'Retryable worker failures.',
      labelNames: ['error_code', 'vertical'],
      registers: [this.registry],
    });
    this.locks = new Counter({
      name: 'ai_vertical_conversation_locks_total',
      help: 'Conversation lock acquisition and ownership outcomes.',
      labelNames: ['outcome'],
      registers: [this.registry],
    });
    this.lockWait = new Histogram({
      name: 'ai_vertical_conversation_lock_wait_seconds',
      help: 'Time spent acquiring a conversation lock.',
      labelNames: ['outcome'],
      buckets: [0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
      registers: [this.registry],
    });
    this.aiRequests = new Counter({
      name: 'ai_vertical_ai_requests_total',
      help: 'Core API to AI service call outcomes.',
      labelNames: ['outcome', 'error_code', 'vertical'],
      registers: [this.registry],
    });
    this.aiDuration = new Histogram({
      name: 'ai_vertical_ai_request_duration_seconds',
      help: 'Core API to AI service call latency.',
      labelNames: ['outcome', 'vertical'],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30, 60],
      registers: [this.registry],
    });
    this.handoffs = new Counter({
      name: 'ai_vertical_agent_handoffs_total',
      help: 'Agent handoffs by sanitized reason code.',
      labelNames: ['reason', 'vertical'],
      registers: [this.registry],
    });
    this.stateMutations = new Counter({
      name: 'ai_vertical_agent_state_mutations_total',
      help: 'Agent state mutation outcomes, including idempotent replays.',
      labelNames: ['operation', 'outcome', 'error_code'],
      registers: [this.registry],
    });
    this.dependencyReady = new Gauge({
      name: 'ai_vertical_dependency_ready',
      help: 'Dependency readiness (1 ready, 0 unavailable).',
      labelNames: ['dependency'],
      registers: [this.registry],
    });
    this.queueDepth = new Gauge({
      name: 'ai_vertical_queue_jobs',
      help: 'Current queue jobs by bounded BullMQ state.',
      labelNames: ['state'],
      registers: [this.registry],
    });
    this.auditFailures = new Counter({
      name: 'ai_vertical_observability_write_failures_total',
      help: 'Failures while persisting sanitized observability events.',
      registers: [this.registry],
    });
  }

  observeHttp(
    method: string,
    route: string,
    statusCode: number,
    durationMs: number,
  ): void {
    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    const labels = { method: label(method), route: label(route, 'unknown') };
    this.httpRequests.inc({ ...labels, status_class: statusClass });
    this.httpDuration.observe(labels, Math.max(durationMs, 0) / 1000);
  }

  observeQueue(outcome: string, errorCode?: string | null): void {
    this.queueEnqueues.inc({
      outcome: label(outcome),
      error_code: label(errorCode),
    });
  }

  observeJob(
    outcome: string,
    vertical: string | null | undefined,
    durationMs: number,
    errorCode?: string | null,
  ): void {
    const labels = {
      outcome: label(outcome),
      error_code: label(errorCode),
      vertical: label(vertical, 'unknown'),
    };
    this.jobs.inc(labels);
    this.jobDuration.observe(
      { outcome: labels.outcome, vertical: labels.vertical },
      Math.max(durationMs, 0) / 1000,
    );
  }

  observeRetry(errorCode: string, vertical?: string | null): void {
    this.retries.inc({
      error_code: label(errorCode),
      vertical: label(vertical, 'unknown'),
    });
  }

  observeLock(outcome: string, durationMs = 0): void {
    const outcomeLabel = label(outcome);
    this.locks.inc({ outcome: outcomeLabel });
    this.lockWait.observe(
      { outcome: outcomeLabel },
      Math.max(durationMs, 0) / 1000,
    );
  }

  observeAi(
    outcome: string,
    vertical: string | null | undefined,
    durationMs: number,
    errorCode?: string | null,
  ): void {
    const labels = {
      outcome: label(outcome),
      error_code: label(errorCode),
      vertical: label(vertical, 'unknown'),
    };
    this.aiRequests.inc(labels);
    this.aiDuration.observe(
      { outcome: labels.outcome, vertical: labels.vertical },
      Math.max(durationMs, 0) / 1000,
    );
  }

  observeHandoff(reason: string | null | undefined, vertical?: string): void {
    this.handoffs.inc({
      reason: label(reason, 'unspecified'),
      vertical: label(vertical, 'unknown'),
    });
  }

  observeStateMutation(
    operation: string,
    outcome: string,
    errorCode?: string | null,
  ): void {
    this.stateMutations.inc({
      operation: label(operation),
      outcome: label(outcome),
      error_code: label(errorCode),
    });
  }

  setDependencyReady(dependency: string, ready: boolean): void {
    this.dependencyReady.set({ dependency: label(dependency) }, ready ? 1 : 0);
  }

  setQueueDepth(state: string, count: number): void {
    this.queueDepth.set({ state: label(state) }, Math.max(0, count));
  }

  observeAuditWriteFailure(): void {
    this.auditFailures.inc();
  }

  contentType(): string {
    return this.registry.contentType;
  }

  async render(): Promise<string> {
    return this.registry.metrics();
  }
}
