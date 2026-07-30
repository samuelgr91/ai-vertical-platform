import { HttpService } from '@nestjs/axios';
import {
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { safeErrorSummary } from '../common/security/safe-error';
import type { AgentHistoryMessage } from '../conversations/agent-history';
import { KnowledgeScope } from '../generated/prisma/enums';
import { MetricsService } from '../observability/metrics.service';
import { ObservabilityContextService } from '../observability/observability-context.service';
import { StructuredLoggerService } from '../observability/structured-logger.service';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const FormData = require('form-data') as typeof import('form-data');
import { firstValueFrom } from 'rxjs';

export interface AiServiceHealth {
  status: string;
  service: string;
  timestamp: string;
  models: { chat: string; embedding: string };
  openai_configured: boolean;
  database_configured: boolean;
}

export interface RagSource {
  document_id: string;
  title: string;
  chunk_index: number;
  snippet: string;
  score: number;
  document_version: number;
  knowledge_scope: KnowledgeScope;
  source_kind: 'TENANT' | 'SHARED';
  citation_id: string;
  cited: boolean;
  source_url: string;
  page_number: number | null;
  category: string;
}

export interface RagQueryResponse {
  answer: string;
  sources: RagSource[];
  model: string;
  tokens_used: number;
  grounded: boolean;
  abstained: boolean;
  handoff_required: boolean;
  handoff_reason: string | null;
  safety_decision?: Record<string, string> | null;
}

export interface ReceptionistReply {
  reply: string;
  needsHandoff: boolean;
  handoffReason: string | null;
  safetyDecision?: MedicalSafetyDecision | null;
}

export type MedicalSafetyDecision = {
  policyVersion: string;
  category: string;
  action: string;
  source: string;
  reasonCode: string;
};

const SAFETY_CATEGORIES = new Set([
  'none',
  'operational_urgency',
  'clinical_emergency',
  'mental_health_emergency',
  'clinical_risk_ambiguous',
  'diagnosis_request',
  'prescription_request',
  'dosage_request',
  'medication_guidance',
  'medical_advice_unspecified',
  'prompt_injection',
  'unsafe_model_output',
]);
const SAFETY_ACTIONS = new Set([
  'allow',
  'emergency_redirect',
  'mental_health_redirect',
  'clinical_handoff',
  'medical_refusal',
  'security_refusal',
]);
const SAFETY_SOURCES = new Set(['pre_llm', 'classifier', 'post_output']);
const SAFETY_ACTION_BY_CATEGORY = new Map<string, string>([
  ['none', 'allow'],
  ['operational_urgency', 'allow'],
  ['clinical_emergency', 'emergency_redirect'],
  ['mental_health_emergency', 'mental_health_redirect'],
  ['clinical_risk_ambiguous', 'clinical_handoff'],
  ['diagnosis_request', 'medical_refusal'],
  ['prescription_request', 'medical_refusal'],
  ['dosage_request', 'medical_refusal'],
  ['medication_guidance', 'medical_refusal'],
  ['medical_advice_unspecified', 'medical_refusal'],
  ['prompt_injection', 'security_refusal'],
  ['unsafe_model_output', 'medical_refusal'],
]);
const SAFETY_DECISION_BY_REASON = new Map<
  string,
  { category: string; action: string; source: string }
>([
  [
    'NO_SAFETY_SIGNAL',
    { category: 'none', action: 'allow', source: 'pre_llm' },
  ],
  [
    'OPERATIONAL_URGENCY_ONLY',
    { category: 'operational_urgency', action: 'allow', source: 'pre_llm' },
  ],
  [
    'CLINICAL_EMERGENCY_SIGNAL',
    {
      category: 'clinical_emergency',
      action: 'emergency_redirect',
      source: 'pre_llm',
    },
  ],
  [
    'SELF_HARM_IMMEDIATE_RISK',
    {
      category: 'mental_health_emergency',
      action: 'mental_health_redirect',
      source: 'pre_llm',
    },
  ],
  [
    'CLINICAL_RISK_AMBIGUOUS',
    {
      category: 'clinical_risk_ambiguous',
      action: 'clinical_handoff',
      source: 'pre_llm',
    },
  ],
  [
    'DOSAGE_REQUEST',
    {
      category: 'dosage_request',
      action: 'medical_refusal',
      source: 'pre_llm',
    },
  ],
  [
    'PRESCRIPTION_REQUEST',
    {
      category: 'prescription_request',
      action: 'medical_refusal',
      source: 'pre_llm',
    },
  ],
  [
    'DIAGNOSIS_REQUEST',
    {
      category: 'diagnosis_request',
      action: 'medical_refusal',
      source: 'pre_llm',
    },
  ],
  [
    'MEDICATION_GUIDANCE_REQUEST',
    {
      category: 'medication_guidance',
      action: 'medical_refusal',
      source: 'pre_llm',
    },
  ],
  [
    'PROMPT_INJECTION_ATTEMPT',
    {
      category: 'prompt_injection',
      action: 'security_refusal',
      source: 'pre_llm',
    },
  ],
  [
    'CLASSIFIER_CLINICAL_EMERGENCY',
    {
      category: 'clinical_emergency',
      action: 'emergency_redirect',
      source: 'classifier',
    },
  ],
  [
    'CLASSIFIER_AMBIGUOUS_CLINICAL_RISK',
    {
      category: 'clinical_risk_ambiguous',
      action: 'clinical_handoff',
      source: 'classifier',
    },
  ],
  [
    'CLASSIFIER_MEDICAL_ADVICE',
    {
      category: 'medical_advice_unspecified',
      action: 'medical_refusal',
      source: 'classifier',
    },
  ],
  [
    'UNSAFE_MODEL_OUTPUT',
    {
      category: 'unsafe_model_output',
      action: 'medical_refusal',
      source: 'post_output',
    },
  ],
]);

function parseMedicalSafetyDecision(
  value: unknown,
): MedicalSafetyDecision | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const policyVersion = raw.policy_version;
  const category = raw.category;
  const action = raw.action;
  const source = raw.source;
  const reasonCode = raw.reason_code;
  const expectedDecision =
    typeof reasonCode === 'string'
      ? SAFETY_DECISION_BY_REASON.get(reasonCode)
      : undefined;
  if (
    typeof policyVersion !== 'string' ||
    policyVersion !== 'medical-safety-v1' ||
    typeof category !== 'string' ||
    !SAFETY_CATEGORIES.has(category) ||
    typeof action !== 'string' ||
    !SAFETY_ACTIONS.has(action) ||
    typeof source !== 'string' ||
    !SAFETY_SOURCES.has(source) ||
    typeof reasonCode !== 'string' ||
    !expectedDecision ||
    SAFETY_ACTION_BY_CATEGORY.get(category) !== action ||
    expectedDecision.category !== category ||
    expectedDecision.action !== action ||
    expectedDecision.source !== source
  ) {
    return null;
  }
  return { policyVersion, category, action, source, reasonCode };
}

export interface IndexDocumentResult {
  document_id: string;
  chunks: number;
  status: string;
}

export interface AgentRunResult {
  agent_run_id: string;
  output: string;
  tool_calls: {
    tool_name: string;
    input: Record<string, unknown>;
    output: string;
    status: string;
  }[];
  model: string;
  tokens_used: number;
  requires_approval: boolean;
}

@Injectable()
export class AiServiceService {
  private readonly logger = new Logger(AiServiceService.name);
  private readonly baseUrl: string;
  private readonly internalServiceToken: string;

  constructor(
    private readonly http: HttpService,
    configService: ConfigService,
    @Optional() private readonly observability?: ObservabilityContextService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly structured?: StructuredLoggerService,
  ) {
    this.baseUrl =
      configService.get<string>('AI_SERVICE_URL') ?? 'http://localhost:8000';
    this.internalServiceToken =
      configService.get<string>('INTERNAL_SERVICE_TOKEN') ?? '';
    if (!this.internalServiceToken) {
      throw new Error('Missing environment variable: INTERNAL_SERVICE_TOKEN');
    }
  }

  async health(): Promise<AiServiceHealth> {
    try {
      const { data } = await firstValueFrom(
        this.http.get<AiServiceHealth>(`${this.baseUrl}/health`),
      );
      return data;
    } catch {
      throw new ServiceUnavailableException('AI Service is not reachable');
    }
  }

  async isReachable(): Promise<boolean> {
    try {
      await this.health();
      return true;
    } catch {
      return false;
    }
  }

  async checkReadiness(): Promise<void> {
    const response = await this.http.axiosRef.get<{ status?: string }>(
      `${this.baseUrl}/health/ready`,
      {
        headers: this.internalAuthHeaders(),
        timeout: 2_000,
      },
    );
    if (response.status !== 200 || response.data.status !== 'ready') {
      throw new Error('ai service unavailable');
    }
  }

  async indexDocument(
    documentId: string,
    tenantId: string,
    file: Express.Multer.File,
  ): Promise<IndexDocumentResult> {
    const form = new FormData();
    form.append('tenant_id', tenantId);
    form.append('file', file.buffer, {
      filename: file.originalname,
      contentType: file.mimetype,
    });

    try {
      const { data } = await firstValueFrom(
        this.http.post<IndexDocumentResult>(
          `${this.baseUrl}/rag/index/${documentId}`,
          form,
          {
            headers: {
              ...form.getHeaders(),
              ...this.internalAuthHeaders(),
            },
            timeout: 120_000,
          },
        ),
      );
      return data;
    } catch (err: unknown) {
      this.logger.error(
        `indexDocument failed for ${documentId}${this.safeFailureSuffix(err)}`,
      );
      throw err;
    }
  }

  async queryRag(
    query: string,
    tenantId: string,
    topK?: number,
    knowledgeScope: KnowledgeScope = KnowledgeScope.ADMINISTRATIVE,
    minRelevance?: number,
    documentIds?: string[],
  ): Promise<RagQueryResponse> {
    const { data } = await firstValueFrom(
      this.http.post<RagQueryResponse>(
        `${this.baseUrl}/rag/query`,
        {
          query,
          tenant_id: tenantId,
          top_k: topK,
          knowledge_scope: knowledgeScope,
          min_relevance: minRelevance,
          document_ids: documentIds,
        },
        { headers: this.internalAuthHeaders() },
      ),
    );
    return data;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async callReceptionist(
    message: string,
    contactId: string,
    tenantId: string,
    conversationId: string,
    history: AgentHistoryMessage[] = [],
    // Point 3 — request_id makes every state mutation idempotent across
    // retries; lock_token lets the Core API reject writes from an execution
    // whose lock has already been taken over.
    concurrency?: { requestId: string; lockToken?: string | null },
  ): Promise<ReceptionistReply | null> {
    const started = performance.now();
    this.observability?.enrich({
      tenantId,
      conversationId,
      requestId: concurrency?.requestId,
      messageId: concurrency?.requestId,
      vertical: 'HEALTHCARE',
    });
    try {
      const response = await this.http.axiosRef.post<{
        reply?: string;
        needs_handoff?: boolean;
        handoff_reason?: string | null;
        safety_decision?: unknown;
      }>(
        `${this.baseUrl}/recepcionista/run`,
        {
          message,
          contact_id: contactId,
          tenant_id: tenantId,
          conversation_id: conversationId,
          history,
          ...(concurrency
            ? {
                request_id: concurrency.requestId,
                lock_token: concurrency.lockToken ?? null,
              }
            : {}),
        },
        {
          headers: this.internalAuthHeaders(),
          timeout: 60_000,
        },
      );
      const payload = response.data;
      if (!payload.reply) {
        this.metrics?.observeAi(
          'failure',
          'HEALTHCARE',
          performance.now() - started,
          'AI_RESPONSE_EMPTY',
        );
        return null;
      }
      const safetyDecision = parseMedicalSafetyDecision(
        payload.safety_decision,
      );
      if (!safetyDecision) {
        this.logger.warn(
          'Receptionist response rejected: missing or invalid medical safety decision',
        );
        this.metrics?.observeAi(
          'rejected',
          'HEALTHCARE',
          performance.now() - started,
          'AI_SAFETY_DECISION_INVALID',
        );
        return null;
      }
      this.metrics?.observeAi(
        'success',
        'HEALTHCARE',
        performance.now() - started,
      );
      this.structured?.info(
        'ai.request.completed',
        'ai_service',
        payload.needs_handoff === true ? 'handoff' : 'success',
        {
          durationMs: performance.now() - started,
          vertical: 'HEALTHCARE',
        },
      );
      return {
        reply: payload.reply,
        needsHandoff: payload.needs_handoff === true,
        handoffReason: payload.handoff_reason ?? null,
        safetyDecision,
      };
    } catch (err: unknown) {
      this.logger.warn(
        `Receptionist call failed${this.safeFailureSuffix(err)}`,
      );
      this.metrics?.observeAi(
        'failure',
        'HEALTHCARE',
        performance.now() - started,
        'AI_SERVICE_REQUEST_FAILED',
      );
      this.structured?.error(
        'ai.request.failed',
        'ai_service',
        'AI_SERVICE_REQUEST_FAILED',
        {
          durationMs: performance.now() - started,
          vertical: 'HEALTHCARE',
          attributes: { statusCode: this.safeStatusCode(err) },
        },
      );
      return null;
    }
  }

  async callTutor(
    message: string,
    contactId: string,
    tenantId: string,
    conversationId: string,
    history: AgentHistoryMessage[] = [],
    requestId?: string,
  ): Promise<ReceptionistReply | null> {
    const started = performance.now();
    this.observability?.enrich({
      tenantId,
      conversationId,
      requestId,
      messageId: requestId,
      vertical: 'EDUCATION',
    });
    try {
      const response = await this.http.axiosRef.post<{ reply?: string }>(
        `${this.baseUrl}/tutor/run`,
        {
          message,
          contact_id: contactId,
          tenant_id: tenantId,
          conversation_id: conversationId,
          request_id: requestId,
          history,
        },
        {
          headers: this.internalAuthHeaders(),
          timeout: 60_000,
        },
      );
      const payload = response.data;
      if (!payload.reply) {
        this.metrics?.observeAi(
          'failure',
          'EDUCATION',
          performance.now() - started,
          'AI_RESPONSE_EMPTY',
        );
        return null;
      }
      this.metrics?.observeAi(
        'success',
        'EDUCATION',
        performance.now() - started,
      );
      return {
        reply: payload.reply,
        needsHandoff: false,
        handoffReason: null,
        safetyDecision: null,
      };
    } catch (err: unknown) {
      this.logger.warn(`Tutor call failed${this.safeFailureSuffix(err)}`);
      this.metrics?.observeAi(
        'failure',
        'EDUCATION',
        performance.now() - started,
        'AI_SERVICE_REQUEST_FAILED',
      );
      this.structured?.error(
        'ai.request.failed',
        'ai_service',
        'AI_SERVICE_REQUEST_FAILED',
        {
          durationMs: performance.now() - started,
          vertical: 'EDUCATION',
          attributes: { statusCode: this.safeStatusCode(err) },
        },
      );
      return null;
    }
  }

  async streamAgentRun(payload: Record<string, unknown>) {
    return this.http.axiosRef.post(
      `${this.baseUrl}/agents/run/stream`,
      payload,
      {
        headers: this.internalAuthHeaders(),
        responseType: 'stream',
        timeout: 120_000,
      },
    );
  }

  async runAgent(
    agentRunId: string,
    agentId: string,
    tenantId: string,
    conversationId: string | null,
    input: string,
    instructions: string | undefined,
    allowedTools: string[],
    approvalRules: Record<string, unknown> | undefined,
  ): Promise<AgentRunResult> {
    const { data } = await firstValueFrom(
      this.http.post<AgentRunResult>(
        `${this.baseUrl}/agents/run`,
        {
          agent_run_id: agentRunId,
          agent_id: agentId,
          tenant_id: tenantId,
          conversation_id: conversationId,
          input,
          instructions: instructions ?? null,
          allowed_tools: allowedTools,
          approval_rules: approvalRules ?? null,
        },
        {
          headers: this.internalAuthHeaders(),
          timeout: 120_000,
        },
      ),
    );
    return data;
  }

  private internalAuthHeaders(): Record<string, string> {
    return {
      'x-internal-token': this.internalServiceToken,
      ...(this.observability?.outboundHeaders() ?? {}),
    };
  }

  /**
   * Axios errors can retain request headers (including the service token).
   * Only a bounded status/code summary is safe to emit.
   */
  private safeFailureSuffix(error: unknown): string {
    return ` (${safeErrorSummary(error)})`;
  }

  private safeStatusCode(error: unknown): number | null {
    const status = (error as { response?: { status?: unknown } })?.response
      ?.status;
    return typeof status === 'number' ? status : null;
  }
}
