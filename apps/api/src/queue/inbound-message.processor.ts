import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConversationAgentRunnerService } from '../conversations/conversation-agent-runner.service';
import { MessageSenderType } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppInboundAudioService } from '../whatsapp/whatsapp-inbound-audio.service';
import { WhatsAppSenderService } from '../whatsapp/whatsapp-sender.service';
import type { TenantMeta } from '../tenants/tenants.service';
import { InboundMessageJob } from './agent-queue.constants';
import { ConversationSequencerService } from './conversation-sequencer.service';

/**
 * Point 4 — everything the webhook used to do inline, now off the request.
 *
 * The job carries only ids. Every fact this processor acts on is re-read from
 * Postgres, so a stale or forged payload cannot steer execution: the tenant
 * comes from the Conversation row, never from the job body.
 *
 * The conversation lock is NOT re-implemented here. This delegates to the
 * Point 3 runner, which owns acquisition, renewal, the ownership token and
 * the lock_lost semantics.
 */
@Injectable()
export class InboundMessageProcessor {
  private readonly logger = new Logger(InboundMessageProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly runner: ConversationAgentRunnerService,
    private readonly sequencer: ConversationSequencerService,
    private readonly whatsapp: WhatsAppSenderService,
    private readonly inboundAudio: WhatsAppInboundAudioService,
    private readonly config: ConfigService,
  ) {}

  async process(job: InboundMessageJob): Promise<void> {
    // ── Re-read the authoritative rows ───────────────────────────────────
    const message = await this.prisma.message.findUnique({
      where: { id: job.messageId },
      select: {
        id: true,
        content: true,
        metadata: true,
        createdAt: true,
        conversationId: true,
        senderType: true,
      },
    });
    if (!message) {
      throw new Error(`Message ${job.messageId} não existe`);
    }
    if (message.senderType !== MessageSenderType.CONTACT) {
      throw new Error(`Message ${job.messageId} não é de um contato`);
    }
    if (message.conversationId !== job.conversationId) {
      // The payload disagrees with the database — refuse rather than trust it.
      throw new Error(
        `Message ${job.messageId} não pertence à conversa ${job.conversationId}`,
      );
    }

    const conversation = await this.prisma.conversation.findUnique({
      where: { id: message.conversationId },
      select: {
        id: true,
        tenantId: true,
        contactId: true,
        contact: { select: { id: true, phone: true } },
        tenant: { select: { id: true, vertical: true, metadata: true } },
      },
    });
    if (!conversation) {
      throw new Error(`Conversa ${message.conversationId} não existe`);
    }
    if (conversation.tenantId !== job.tenantId) {
      throw new Error(
        `Conversa ${conversation.id} não pertence ao tenant informado no job`,
      );
    }
    if (!conversation.contactId || !conversation.contact) {
      throw new Error(`Conversa ${conversation.id} não tem contato associado`);
    }

    if (
      conversation.tenant.vertical !== 'HEALTHCARE' &&
      conversation.tenant.vertical !== 'EDUCATION'
    ) {
      throw new Error(
        `Conversa ${conversation.id}: vertical sem agente de WhatsApp`,
      );
    }

    const waConfig = ((conversation.tenant.metadata ?? {}) as TenantMeta)
      .whatsappConfig;

    const [officialSeq] = await this.sequencer.getTickets(
      conversation.tenantId,
      conversation.id,
      [message.id],
    );
    if (officialSeq !== job.seq) {
      throw new Error(
        `Message ${message.id}: ordem do job não corresponde ao ticket oficial`,
      );
    }

    // ── Wait for this conversation's turn ────────────────────────────────
    // The lock prevents overlap; this preserves ORDER. Without it, job B
    // could win the lock before job A of the same conversation.
    const ordered = await this.sequencer.waitForTurn(
      conversation.tenantId,
      conversation.id,
      job.seq,
      {
        timeoutMs: Number(
          this.config.get<string>('AGENT_ORDER_WAIT_MS', '60000'),
        ),
      },
    );
    if (!ordered) {
      // Failing is correct: processing out of order would answer the patient's
      // second message before the first.
      throw new Error(
        `Conversa ${conversation.id}: ordem ${job.seq} não pôde ser respeitada`,
      );
    }

    try {
      // ── History is loaded HERE, not in the HTTP request ────────────────
      const messageContent = await this.resolveMessageContent({
        id: message.id,
        content: message.content,
        metadata: message.metadata,
        tenantId: conversation.tenantId,
        contactId: conversation.contactId,
        vertical: conversation.tenant.vertical,
        apiToken: waConfig?.apiToken,
      });
      const history = await this.buildHistory(
        conversation.tenantId,
        conversation.id,
        message.id,
        message.createdAt,
        job.seq,
      );

      const outcome = await this.runner.run({
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
        contactId: conversation.contactId,
        vertical: conversation.tenant.vertical,
        message: messageContent,
        history,
        // Point 3 contract: the Message id is the request id, so every state
        // mutation keeps its idempotency key across retries of this job.
        requestId: message.id,
      });

      if (outcome.status === 'lock_unavailable') {
        // Another execution owns the conversation. Surfacing the failure lets
        // the queue decide; silently completing would drop the message.
        throw new Error(
          `Conversa ${conversation.id}: lock indisponível — job será reprocessado`,
        );
      }

      if (outcome.status === 'lock_lost') {
        // The reply may describe work done by a worker that no longer owned
        // the conversation. It must not be sent, and the job must not be
        // marked done.
        await this.persistHandoff(conversation.id, 'conversation_lock_lost');
        throw new Error(
          `Conversa ${conversation.id}: lock perdido durante a execução — resposta descartada`,
        );
      }

      const reply = outcome.reply;
      if (!reply?.reply) {
        throw new Error(
          `Conversa ${conversation.id}: agente não produziu resposta`,
        );
      }

      // ── Persist BEFORE sending, so the job never completes with an
      //    unrecorded answer.
      await this.prisma.message.create({
        data: {
          conversationId: conversation.id,
          senderType: MessageSenderType.AGENT,
          content: reply.reply,
        },
      });
      if (reply.needsHandoff) {
        await this.persistHandoff(conversation.id, reply.handoffReason ?? null);
      }

      if (waConfig?.enabled && waConfig.phoneNumberId && waConfig.apiToken) {
        const sent = await this.whatsapp.sendText(
          waConfig.phoneNumberId,
          waConfig.apiToken,
          conversation.contact.phone ?? '',
          reply.reply,
        );
        if (!sent) {
          throw new Error(
            `Conversa ${conversation.id}: resposta persistida, mas envio falhou`,
          );
        }
      }
    } finally {
      // Always advance, even on failure: otherwise one bad job would block
      // every later message of this conversation indefinitely. Retry policy
      // is Point 5.
      await this.sequencer.complete(
        conversation.tenantId,
        conversation.id,
        job.seq,
      );
    }
  }

  /** Prior turns, excluding the message being processed. */
  private async buildHistory(
    tenantId: string,
    conversationId: string,
    currentMessageId: string,
    currentCreatedAt: Date,
    currentSeq: number,
    limit = 10,
  ): Promise<{ role: string; content: string }[]> {
    const msgs = await this.prisma.message.findMany({
      where: {
        conversationId,
        id: { not: currentMessageId },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit * 3,
      select: {
        id: true,
        senderType: true,
        content: true,
        createdAt: true,
      },
    });
    const contacts = msgs.filter(
      (message) => message.senderType === MessageSenderType.CONTACT,
    );
    const ticketValues = await this.sequencer.getTickets(
      tenantId,
      conversationId,
      contacts.map((message) => message.id),
    );
    const tickets = new Map(
      contacts.map((message, index) => [message.id, ticketValues[index]]),
    );

    return msgs
      .reverse()
      .filter((message) => {
        if (message.senderType !== MessageSenderType.CONTACT) return true;
        const ticket = tickets.get(message.id);
        // Legacy/non-WhatsApp contact messages have no queue ticket; only
        // include them when they were persisted before this inbound turn.
        return ticket !== null && ticket !== undefined
          ? ticket < currentSeq
          : message.createdAt < currentCreatedAt;
      })
      .slice(-limit)
      .map((message) => ({
        role:
          message.senderType === MessageSenderType.CONTACT
            ? 'user'
            : 'assistant',
        content: message.content,
      }));
  }

  private async resolveMessageContent(params: {
    id: string;
    content: string;
    metadata: unknown;
    tenantId: string;
    contactId: string;
    vertical: string;
    apiToken?: string;
  }): Promise<string> {
    const metadata =
      params.metadata &&
      typeof params.metadata === 'object' &&
      !Array.isArray(params.metadata)
        ? (params.metadata as Record<string, unknown>)
        : {};

    if (
      metadata.messageType !== 'audio' ||
      metadata.transcriptionPending !== true
    ) {
      return params.content;
    }

    const mediaId =
      typeof metadata.mediaId === 'string' ? metadata.mediaId : null;
    if (!mediaId || !params.apiToken) {
      throw new Error(`Message ${params.id}: áudio sem configuração válida`);
    }

    const transcribed = await this.inboundAudio.transcribe({
      mediaId,
      apiToken: params.apiToken,
      tenantId: params.tenantId,
      contactId: params.contactId,
      analyzeAccent: params.vertical === 'EDUCATION',
    });
    const content =
      transcribed ?? '[Áudio recebido — não foi possível transcrever]';

    await this.prisma.message.update({
      where: { id: params.id },
      data: {
        content,
        metadata: {
          ...metadata,
          transcriptionPending: false,
        },
      },
    });
    return content;
  }

  /** Sticky audit flag — a later success never clears a prior failure. */
  private async persistHandoff(
    conversationId: string,
    reason: string | null,
  ): Promise<void> {
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { needsHandoff: true, handoffReason: reason },
    });
  }
}
