import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  MessageProcessingStatus,
  MessageSenderType,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import {
  AiServiceService,
  MedicalSafetyDecision,
  RagSource,
} from '../ai-service/ai-service.service';
import { safeErrorSummary } from '../common/security/safe-error';
import {
  AGENT_HISTORY_MAX_MESSAGES,
  type AgentHistoryMessage,
  buildAgentHistory,
} from './agent-history';
import { ConversationAgentRunnerService } from './conversation-agent-runner.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { ObservabilityContextService } from '../observability/observability-context.service';
import { ObservabilityEventService } from '../observability/observability-event.service';

// Type alias (not interface) on purpose: aliases carry an implicit index
// signature, which Prisma's InputJsonValue requires for the metadata column.
type MessageMeta = {
  agent?: string;
  sources?: { documentId: string; title: string; score: number }[];
  safetyDecision?: MedicalSafetyDecision;
};

@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly aiService: AiServiceService,
    private readonly agentRunner: ConversationAgentRunnerService,
    @Optional() private readonly observability?: ObservabilityContextService,
    @Optional() private readonly events?: ObservabilityEventService,
  ) {}

  async listThreads(tenantId: string) {
    const convs = await this.prisma.conversation.findMany({
      where: { tenantId },
      include: {
        _count: { select: { messages: true } },
        messages: { orderBy: { createdAt: 'desc' }, take: 1 },
        contact: { select: { id: true, name: true, email: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    // Check pending approvals for each conversation
    const pendingApprovalConvIds = new Set(
      (
        await this.prisma.approval.findMany({
          where: {
            tenantId,
            status: 'PENDING',
            agentRun: { conversationId: { in: convs.map((c) => c.id) } },
          },
          select: { agentRun: { select: { conversationId: true } } },
        })
      )
        .map((a) => a.agentRun?.conversationId)
        .filter(Boolean) as string[],
    );

    return convs.map((c) => {
      const meta = (c.metadata ?? {}) as Record<string, unknown>;
      const lastMsg = c.messages[0];
      return {
        id: c.id,
        title:
          (meta.title as string) ??
          `Conversa ${c.createdAt.toLocaleDateString('pt-BR')}`,
        channel: c.channel,
        status: c.status,
        contact: c.contact ?? null,
        updatedAt: c.updatedAt.toISOString(),
        messageCount: c._count.messages,
        lastMessage: lastMsg ? lastMsg.content.slice(0, 80) : null,
        hasPendingApproval: pendingApprovalConvIds.has(c.id),
        needsHandoff: c.needsHandoff,
        handoffReason: c.handoffReason,
      };
    });
  }

  async updateStatus(tenantId: string, id: string, status: string) {
    const conv = await this.prisma.conversation.findFirst({
      where: { id, tenantId },
    });
    if (!conv) throw new NotFoundException('Conversa não encontrada');
    const updated = await this.prisma.conversation.update({
      where: { id },
      data: { status },
    });
    return { id: updated.id, status: updated.status };
  }

  async createThread(tenantId: string, dto: CreateConversationDto) {
    const conv = await this.prisma.conversation.create({
      data: {
        tenantId,
        contactId: dto.contactId,
        channel: 'WEB',
        status: 'open',
        metadata: { title: dto.title ?? 'Nova conversa' },
      },
    });

    return {
      id: conv.id,
      title: dto.title ?? 'Nova conversa',
      updatedAt: conv.updatedAt.toISOString(),
      messageCount: 0,
      lastMessage: null,
    };
  }

  async getMessages(tenantId: string, conversationId: string) {
    const conv = await this.prisma.conversation.findFirst({
      where: { id: conversationId, tenantId },
    });
    if (!conv) throw new NotFoundException('Conversa não encontrada');

    const msgs = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        senderType: true,
        content: true,
        createdAt: true,
        metadata: true,
        processingStatus: true,
        correlationId: true,
      },
    });

    return msgs.map((m) => this.toMessageResponse(m));
  }

  async sendMessage(
    tenantId: string,
    conversationId: string,
    userId: string,
    content: string,
  ) {
    const conv = await this.prisma.conversation.findFirst({
      where: { id: conversationId, tenantId },
    });
    if (!conv) throw new NotFoundException('Conversa não encontrada');

    // Build history BEFORE saving current message so it is not passed twice to the agent
    const history: AgentHistoryMessage[] = conv.contactId
      ? await this._buildHistory(conversationId)
      : [];

    // The internal-service auth path stamps userId='service' (a sentinel, not a
    // UUID). Don't FK-link those messages to a real user — store as anonymous.
    const userIdForMessage = userId === 'service' ? null : userId;
    // The stored id is this turn's request_id (Point 3): the AI service
    // derives its idempotency keys from it, so a retry of the same turn
    // replays instead of re-executing.
    const trace = this.observability?.snapshot();
    const inboundMessage = await this.prisma.message.create({
      data: {
        conversationId,
        userId: userIdForMessage,
        senderType: MessageSenderType.USER,
        content,
        correlationId: trace?.correlationId,
        traceId: trace?.traceId,
      },
      select: { id: true },
    });
    this.observability?.enrich({
      tenantId,
      conversationId,
      messageId: inboundMessage.id,
      requestId: inboundMessage.id,
    });
    await this.events?.record({
      tenantId,
      conversationId,
      messageId: inboundMessage.id,
      requestId: inboundMessage.id,
      eventCode: 'dashboard.message.persisted',
      stage: 'dashboard',
      outcome: 'success',
      attributes: { source: 'dashboard' },
    });

    let replyContent: string;
    let sources: RagSource[] = [];
    let needsHandoff = false;
    let handoffReason: string | null = null;
    let safetyDecision: MedicalSafetyDecision | null = null;

    try {
      if (conv.contactId) {
        // Point 3 — same locked path as the WhatsApp webhook, so a dashboard
        // reply and an inbound message can never mutate this conversation's
        // state at the same time.
        const outcome = await this.agentRunner.run({
          tenantId,
          conversationId,
          contactId: conv.contactId,
          message: content,
          history,
          requestId: inboundMessage.id,
        });
        if (outcome.status === 'lock_lost') {
          replyContent =
            'Não consegui concluir esta solicitação com segurança. A equipe precisa verificar o atendimento.';
          needsHandoff = true;
          handoffReason = 'conversation_lock_lost';
        } else if (outcome.status === 'lock_unavailable') {
          replyContent =
            'Esta conversa está sendo processada neste momento. Tente novamente em instantes.';
        } else if (outcome.reply) {
          replyContent = outcome.reply.reply;
          needsHandoff = outcome.reply.needsHandoff;
          handoffReason = outcome.reply.handoffReason;
          safetyDecision = outcome.reply.safetyDecision ?? null;
        } else {
          replyContent =
            'Não foi possível processar sua pergunta no momento. Tente novamente em instantes.';
        }
      } else {
        // Fallback: RAG for conversations without a linked contact
        const ragResult = await this.aiService.queryRag(content, tenantId);
        replyContent = ragResult.answer;
        sources = ragResult.sources;
      }
    } catch (err: unknown) {
      this.logger.warn(`AI query failed: ${safeErrorSummary(err)}`);
      replyContent =
        'Não foi possível processar sua pergunta no momento. Tente novamente em instantes.';
    }

    const meta: MessageMeta = {
      agent: conv.contactId ? 'Recepcionista Virtual' : 'Assistente IA',
      sources: sources.map((s) => ({
        documentId: s.document_id,
        title: s.title,
        score: s.score,
      })),
      ...(safetyDecision ? { safetyDecision } : {}),
    };

    const agentMsg = await this.prisma.message.create({
      data: {
        conversationId,
        senderType: MessageSenderType.AGENT,
        content: replyContent,
        metadata: meta,
        correlationId: trace?.correlationId,
        traceId: trace?.traceId,
      },
    });
    await this.events?.record({
      tenantId,
      conversationId,
      messageId: inboundMessage.id,
      requestId: inboundMessage.id,
      eventCode: 'agent.response.persisted',
      stage: 'response_persistence',
      outcome: needsHandoff ? 'handoff' : 'success',
      attributes: { source: 'dashboard' },
    });

    // Update conversation timestamp and (if the agent flagged it) handoff. The
    // flag is sticky for the conversation lifetime — a later successful turn
    // does not clear it, because the prior failure still happened.
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        updatedAt: new Date(),
        ...(needsHandoff ? { needsHandoff: true, handoffReason } : {}),
      },
    });

    return this.toMessageResponse(agentMsg);
  }

  private async _buildHistory(
    conversationId: string,
    limit = AGENT_HISTORY_MAX_MESSAGES,
  ): Promise<AgentHistoryMessage[]> {
    const msgs = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit * 2,
      select: { senderType: true, content: true },
    });
    return buildAgentHistory(msgs.reverse(), limit);
  }

  private toMessageResponse(m: {
    id: string;
    senderType: MessageSenderType;
    content: string;
    metadata: unknown;
    createdAt: Date;
    processingStatus?: MessageProcessingStatus | null;
    correlationId?: string | null;
  }) {
    const meta = (m.metadata ?? {}) as MessageMeta;
    const role: 'user' | 'assistant' =
      m.senderType === MessageSenderType.USER ||
      m.senderType === MessageSenderType.CONTACT
        ? 'user'
        : 'assistant';

    return {
      id: m.id,
      role,
      content: m.content,
      createdAt: m.createdAt.toISOString(),
      agent: meta.agent,
      sources:
        meta.sources?.map((s) => ({
          documentId: s.documentId,
          title: s.title,
        })) ?? [],
      safetyDecision: meta.safetyDecision ?? null,
      processingStatus: m.processingStatus ?? null,
      correlationId: m.correlationId ?? null,
    };
  }
}
