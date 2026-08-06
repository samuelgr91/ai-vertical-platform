import { USE_MOCKS, apiFetch, mockDelay } from "./api";

export interface DependencyCheck {
  status: "ready" | "unavailable";
  latencyMs: number;
}

export interface OperationsOverview {
  generatedAt: string;
  range: { from: string; to: string };
  readiness: {
    status: "ready" | "not_ready";
    service: "core-api";
    timestamp: string;
    checks: Record<string, DependencyCheck>;
  };
  queue: {
    status: "available" | "unavailable";
    name: string | null;
    counts: Record<string, number>;
  };
  processing: { total: number; byStatus: Record<string, number> };
  deliveries: { total: number; byStatus: Record<string, number> };
  calendar: {
    outbox: { total: number; byStatus: Record<string, number> };
    openConflicts: number;
    googleAuthority: {
      targetLatencyMs: number;
      fallbackPollMs: number;
      connections: {
        total: number;
        byStatus: Record<string, number>;
        stale: number;
        activeWatchChannels: number;
        maxObservedLagMs: number | null;
      };
      externalBusyBlocks: number;
      mutations: { total: number; byStatus: Record<string, number> };
      patientNotices: { total: number; byType: Record<string, number> };
    };
  };
  reschedules: { total: number; byStatus: Record<string, number> };
  observability: {
    total: number;
    byOutcome: Record<string, number>;
    successRate: number | null;
    durationMs: {
      count: number;
      average: number | null;
      p50: number | null;
      p95: number | null;
    };
  };
  incidents: {
    activeHandoffs: number;
    failedMessages: number;
    enqueueFailures: number;
    ambiguousDeliveries: number;
    failedCalendarCommands: number;
    calendarConflicts: number;
    staleGoogleConnections: number;
    pendingCalendarCompensations: number;
    expiredPendingReschedules: number;
  };
}

export interface OperationsEvent {
  id: string;
  conversationId: string | null;
  messageId: string | null;
  correlationId: string;
  requestId: string | null;
  jobId: string | null;
  traceId: string;
  eventCode: string;
  stage: string;
  outcome: string;
  errorCode: string | null;
  vertical: string | null;
  durationMs: number | null;
  attributes: Record<string, string | number | boolean | null> | null;
  createdAt: string;
}

export interface OperationsEventsResponse {
  data: OperationsEvent[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  range: { from: string; to: string };
}

export interface OperationsFilters {
  from: string;
  to: string;
  stage?: string;
  outcome?: string;
  correlationId?: string;
  page?: number;
  pageSize?: number;
}

const now = new Date();
const yesterday = new Date(now.getTime() - 86_400_000);
const mockOverview: OperationsOverview = {
  generatedAt: now.toISOString(),
  range: { from: yesterday.toISOString(), to: now.toISOString() },
  readiness: {
    status: "ready",
    service: "core-api",
    timestamp: now.toISOString(),
    checks: {
      postgres: { status: "ready", latencyMs: 4 },
      redis: { status: "ready", latencyMs: 2 },
      queue: { status: "ready", latencyMs: 3 },
      aiService: { status: "ready", latencyMs: 18 },
    },
  },
  queue: {
    status: "available",
    name: "agent-inbound",
    counts: { waiting: 2, active: 1, delayed: 0, failed: 1, completed: 132 },
  },
  processing: { total: 128, byStatus: { COMPLETED: 124, RETRY_SCHEDULED: 2, FAILED: 2 } },
  deliveries: { total: 126, byStatus: { SENT: 124, RETRY_SCHEDULED: 1, FAILED: 1 } },
  calendar: {
    outbox: { total: 14, byStatus: { COMPLETED: 13, RETRY: 1 } },
    openConflicts: 0,
    googleAuthority: {
      targetLatencyMs: 30_000,
      fallbackPollMs: 60_000,
      connections: {
        total: 2,
        byStatus: { ACTIVE: 2 },
        stale: 0,
        activeWatchChannels: 2,
        maxObservedLagMs: 4_200,
      },
      externalBusyBlocks: 3,
      mutations: { total: 8, byStatus: { COMMITTED: 8 } },
      patientNotices: { total: 1, byType: { MANUAL_RESCHEDULE: 1 } },
    },
  },
  reschedules: { total: 8, byStatus: { CONFIRMED: 6, DECLINED: 1, PENDING: 1 } },
  observability: {
    total: 402,
    byOutcome: { success: 382, replay: 9, retry: 6, failure: 5 },
    successRate: 97.26,
    durationMs: { count: 128, average: 840, p50: 690, p95: 1_920 },
  },
  incidents: {
    activeHandoffs: 1,
    failedMessages: 2,
    enqueueFailures: 0,
    ambiguousDeliveries: 0,
    failedCalendarCommands: 0,
    calendarConflicts: 0,
    staleGoogleConnections: 0,
    pendingCalendarCompensations: 0,
    expiredPendingReschedules: 0,
  },
};

const mockEvents: OperationsEvent[] = [
  {
    id: "op-1",
    conversationId: "conversation-1",
    messageId: "message-1",
    correlationId: "corr-demo-1",
    requestId: "message-1",
    jobId: "inbound-message:message-1",
    traceId: "00112233445566778899aabbccddeeff",
    eventCode: "worker.processing.completed",
    stage: "worker",
    outcome: "success",
    errorCode: null,
    vertical: "HEALTHCARE",
    durationMs: 812,
    attributes: { attemptNumber: 1 },
    createdAt: now.toISOString(),
  },
];

function buildQuery(filters: OperationsFilters): string {
  const params = new URLSearchParams({
    from: filters.from,
    to: filters.to,
    page: String(filters.page ?? 1),
    pageSize: String(filters.pageSize ?? 25),
  });
  if (filters.stage) params.set("stage", filters.stage);
  if (filters.outcome) params.set("outcome", filters.outcome);
  if (filters.correlationId) params.set("correlationId", filters.correlationId);
  return params.toString();
}

export const operationsService = {
  async getOverview(filters: Pick<OperationsFilters, "from" | "to">): Promise<OperationsOverview> {
    if (USE_MOCKS) return mockDelay({ ...mockOverview, range: { ...filters } });
    const params = new URLSearchParams(filters);
    return apiFetch<OperationsOverview>(`/operations/overview?${params.toString()}`);
  },

  async getEvents(filters: OperationsFilters): Promise<OperationsEventsResponse> {
    if (USE_MOCKS) {
      return mockDelay({
        data: [...mockEvents],
        pagination: {
          page: filters.page ?? 1,
          pageSize: filters.pageSize ?? 25,
          total: 1,
          totalPages: 1,
        },
        range: { from: filters.from, to: filters.to },
      });
    }
    return apiFetch<OperationsEventsResponse>(`/operations/events?${buildQuery(filters)}`);
  },
};
