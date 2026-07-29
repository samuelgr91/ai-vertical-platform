import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConversationAgentRunnerService } from '../conversations/conversation-agent-runner.service';
import { MessageSenderType } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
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
    private readonly config: ConfigService,
  ) {}

  async process(job: InboundMessageJob): Promise<void> {
    // ── Re-read the authoritative rows ───────────────────────────────────
    const message = await this.prisma.message.findUnique({
      where: { id: job.messageId },
      select: {
        id: true,
        content: true,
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

    const waConfig = ((conversation.tenant.metadata ?? {}) as TenantMeta)
      .whatsappConfig;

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
      const history = await this.buildHistory(conversation.id, message.id);

      const outcome = await this.runner.run({
        tenantId: conversation.tenantId,
        conversationId: conversation.id,
        contactId: conversation.contactId,
        message: message.content,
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
      if (!reply?.reply) return;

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
        await this.whatsapp.sendText(
          waConfig.phoneNumberId,
          waConfig.apiToken,
          conversation.contact.phone ?? '',
          reply.reply,
        );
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
    conversationId: string,
    currentMessageId: string,
    limit = 10,
  ): Promise<{ role: string; content: string }[]> {
    const msgs = await this.prisma.message.findMany({
      where: { conversationId, id: { not: currentMessageId } },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { senderType: true, content: true },
    });
    return msgs.reverse().map((m) => ({
      role: m.senderType === MessageSenderType.CONTACT ? 'user' : 'assistant',
      content: m.content,
    }));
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
