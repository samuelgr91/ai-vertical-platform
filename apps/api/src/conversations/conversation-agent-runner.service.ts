import { Injectable, Logger } from '@nestjs/common';
import {
  AiServiceService,
  ReceptionistReply,
} from '../ai-service/ai-service.service';
import { ConversationLockService } from '../redis/conversation-lock.service';
import type { AgentHistoryMessage } from './agent-history';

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
  ) {}

  async run(req: AgentRunRequest): Promise<AgentRunOutcome> {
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
        return { status: 'lock_lost' };
      }
      // Never proceed unlocked: Redis is unavailable or another execution
      // already owns this conversation.
      this.logger.warn(
        `Lock indisponível para a conversa ${req.conversationId} — execução recusada`,
      );
      return { status: 'lock_unavailable' };
    }
    return { status: 'ok', reply: outcome.result };
  }
}
