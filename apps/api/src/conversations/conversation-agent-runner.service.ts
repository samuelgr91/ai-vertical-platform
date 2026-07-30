import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  AiServiceService,
  ReceptionistReply,
} from '../ai-service/ai-service.service';
import { ConversationLockService } from '../redis/conversation-lock.service';
import type { AgentHistoryMessage } from './agent-history';
import { MetricsService } from '../observability/metrics.service';
import { ObservabilityContextService } from '../observability/observability-context.service';
import { ObservabilityEventService } from '../observability/observability-event.service';
import { StructuredLoggerService } from '../observability/structured-logger.service';

export interface AgentRunRequest {
  tenantId: string;
  conversationId: string;
  contactId: string;
  /** Defaults to HEALTHCARE for existing dashboard callers. */
  vertical?: string;
  message: string;
  history: AgentHistoryMessage[];
  /**
   * Stable id for this inbound request — the Message row id. It must survive
   * retries unchanged: the AI service derives every mutation's idempotency
   * key from it, so a fresh id per attempt would defeat idempotency entirely.
   */
  requestId: string;
}

export type AgentRunOutcome =
  | { status: 'ok'; reply: ReceptionistReply | null }
  | { status: 'lock_unavailable' }
  | { status: 'lock_lost' };

/**
 * Point 3 — the single place a healthcare agent run happens.
 *
 * Both entry points (WhatsApp webhook and the dashboard) funnel through here
 * so exactly one execution per conversation can be in flight. The lock spans
 * the whole turn — reading state, calling the AI service, and every state
 * mutation it triggers — because those steps only make sense as one unit.
 *
 * The lock is coordination, not correctness: its token is forwarded to the AI
 * service and back into each Core API mutation, but Postgres still
 * compare-and-sets on `version`. If the lock lapses mid-run, the stale writer
 * is rejected either way.
 */
@Injectable()
export class ConversationAgentRunnerService {
  private readonly logger = new Logger(ConversationAgentRunnerService.name);

  constructor(
    private readonly aiService: AiServiceService,
    private readonly locks: ConversationLockService,
    @Optional() private readonly observability?: ObservabilityContextService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly events?: ObservabilityEventService,
    @Optional() private readonly structured?: StructuredLoggerService,
  ) {}

  async run(req: AgentRunRequest): Promise<AgentRunOutcome> {
    const started = performance.now();
    const vertical = req.vertical ?? 'HEALTHCARE';
    this.observability?.enrich({
      tenantId: req.tenantId,
      conversationId: req.conversationId,
      requestId: req.requestId,
      messageId: req.requestId,
      vertical,
    });
    await this.events?.record({
      tenantId: req.tenantId,
      conversationId: req.conversationId,
      messageId: req.requestId,
      requestId: req.requestId,
      vertical,
      eventCode: 'agent.run.started',
      stage: 'agent',
      outcome: 'started',
    });
    const outcome = await this.locks.withLock(
      req.tenantId,
      req.conversationId,
      async (handle) => {
        if (req.vertical === 'EDUCATION') {
          return this.aiService.callTutor(
            req.message,
            req.contactId,
            req.tenantId,
            req.conversationId,
            req.history,
            req.requestId,
          );
        }
        return this.aiService.callReceptionist(
          req.message,
          req.contactId,
          req.tenantId,
          req.conversationId,
          req.history,
          { requestId: req.requestId, lockToken: handle.token },
        );
      },
    );

    if (!outcome.acquired) {
      if (outcome.reason === 'lost') {
        this.logger.warn(
          `Lock da conversa ${req.conversationId} foi perdido — resposta do agente descartada`,
        );
        await this.events?.record({
          tenantId: req.tenantId,
          conversationId: req.conversationId,
          messageId: req.requestId,
          requestId: req.requestId,
          vertical,
          eventCode: 'agent.run.lock_lost',
          stage: 'lock',
          outcome: 'lost',
          errorCode: 'CONVERSATION_LOCK_LOST',
          durationMs: performance.now() - started,
        });
        this.structured?.warn('agent.run.lock_lost', 'lock', 'lost', {
          errorCode: 'CONVERSATION_LOCK_LOST',
          durationMs: performance.now() - started,
          vertical,
        });
        return { status: 'lock_lost' };
      }
      // Never proceed unlocked: Redis is unavailable or another execution
      // already owns this conversation.
      this.logger.warn(
        `Lock indisponível para a conversa ${req.conversationId} — execução recusada`,
      );
      await this.events?.record({
        tenantId: req.tenantId,
        conversationId: req.conversationId,
        messageId: req.requestId,
        requestId: req.requestId,
        vertical,
        eventCode: 'agent.run.lock_unavailable',
        stage: 'lock',
        outcome: 'unavailable',
        errorCode: 'CONVERSATION_LOCK_UNAVAILABLE',
        durationMs: performance.now() - started,
      });
      return { status: 'lock_unavailable' };
    }
    const runOutcome = outcome.result?.needsHandoff ? 'handoff' : 'success';
    if (outcome.result?.needsHandoff) {
      this.metrics?.observeHandoff(outcome.result.handoffReason, vertical);
    }
    await this.events?.record({
      tenantId: req.tenantId,
      conversationId: req.conversationId,
      messageId: req.requestId,
      requestId: req.requestId,
      vertical,
      eventCode: 'agent.run.completed',
      stage: 'agent',
      outcome: runOutcome,
      durationMs: performance.now() - started,
    });
    this.structured?.info('agent.run.completed', 'agent', runOutcome, {
      durationMs: performance.now() - started,
      vertical,
    });
    return { status: 'ok', reply: outcome.result };
  }
}
