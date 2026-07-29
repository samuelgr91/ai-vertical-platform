import { HttpService } from '@nestjs/axios';
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
}

export interface RagQueryResponse {
  answer: string;
  sources: RagSource[];
  model: string;
  tokens_used: number;
}

export interface ReceptionistReply {
  reply: string;
  needsHandoff: boolean;
  handoffReason: string | null;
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

  constructor(
    private readonly http: HttpService,
    configService: ConfigService,
  ) {
    this.baseUrl =
      configService.get<string>('AI_SERVICE_URL') ?? 'http://localhost:8000';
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
          { headers: form.getHeaders(), timeout: 120_000 },
        ),
      );
      return data;
    } catch (err: unknown) {
      this.logger.error(`indexDocument failed for ${documentId}`, err);
      throw err;
    }
  }

  async queryRag(
    query: string,
    tenantId: string,
    topK = 5,
  ): Promise<RagQueryResponse> {
    const { data } = await firstValueFrom(
      this.http.post<RagQueryResponse>(`${this.baseUrl}/rag/query`, {
        query,
        tenant_id: tenantId,
        top_k: topK,
      }),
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
    history: { role: string; content: string }[] = [],
    // Point 3 — request_id makes every state mutation idempotent across
    // retries; lock_token lets the Core API reject writes from an execution
    // whose lock has already been taken over.
    concurrency?: { requestId: string; lockToken?: string | null },
  ): Promise<ReceptionistReply | null> {
    try {
      const response = await this.http.axiosRef.post<{
        reply?: string;
        needs_handoff?: boolean;
        handoff_reason?: string | null;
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
        { timeout: 60_000 },
      );
      const payload = response.data;
      if (!payload.reply) return null;
      return {
        reply: payload.reply,
        needsHandoff: payload.needs_handoff === true,
        handoffReason: payload.handoff_reason ?? null,
      };
    } catch (err: unknown) {
      this.logger.warn(`Receptionist call failed: ${String(err)}`);
      return null;
    }
  }

  async callTutor(
    message: string,
    contactId: string,
    tenantId: string,
    conversationId: string,
    history: { role: string; content: string }[] = [],
  ): Promise<ReceptionistReply | null> {
    try {
      const response = await this.http.axiosRef.post<{ reply?: string }>(
        `${this.baseUrl}/tutor/run`,
        {
          message,
          contact_id: contactId,
          tenant_id: tenantId,
          conversation_id: conversationId,
          history,
        },
        { timeout: 60_000 },
      );
      const payload = response.data;
      if (!payload.reply) return null;
      return {
        reply: payload.reply,
        needsHandoff: false,
        handoffReason: null,
      };
    } catch (err: unknown) {
      this.logger.warn(`Tutor call failed: ${String(err)}`);
      return null;
    }
  }

  async streamAgentRun(payload: Record<string, unknown>) {
    return this.http.axiosRef.post(
      `${this.baseUrl}/agents/run/stream`,
      payload,
      { responseType: 'stream', timeout: 120_000 },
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
        { timeout: 120_000 },
      ),
    );
    return data;
  }
}
