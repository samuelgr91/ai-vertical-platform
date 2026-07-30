import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  ConversationChannel,
  MessageSenderType,
} from '../generated/prisma/enums';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AgentQueueService } from '../queue/agent-queue.service';
import { InboundMessageProcessingService } from '../queue/inbound-message-processing.service';
import type { TenantMeta } from '../tenants/tenants.service';
import { constantTimeEqual } from '../common/security/constant-time';
import { ObservabilityContextService } from '../observability/observability-context.service';
import { ObservabilityEventService } from '../observability/observability-event.service';
import { StructuredLoggerService } from '../observability/structured-logger.service';

/** The inbound Message was committed, but Redis did not confirm its job. */
export class WebhookEnqueueError extends ServiceUnavailableException {
  constructor() {
    super({
      code: 'WEBHOOK_ENQUEUE_FAILED',
      stage: 'webhook',
      message:
        'Mensagem registrada, mas não foi possível enfileirar o processamento.',
    });
  }
}

interface ExistingInboundMessage {
  id: string;
  conversationId: string;
  correlationId: string | null;
  traceId: string | null;
  conversation: { tenantId: string };
}

interface WhatsAppConfig {
  enabled?: boolean;
  phoneNumberId?: string;
  apiToken?: string;
  verifyToken?: string;
  allowedPhones?: string[];
}

/**
 * The HTTP side of Point 4.
 *
 * It validates the provider envelope, resolves Contact/Conversation, stores
 * the inbound Message and waits only for BullMQ to acknowledge the job. It
 * never loads history, calls an agent, downloads audio or sends WhatsApp.
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentQueue: AgentQueueService,
    private readonly processing: InboundMessageProcessingService,
    @Optional() private readonly observability?: ObservabilityContextService,
    @Optional() private readonly events?: ObservabilityEventService,
    @Optional() private readonly structured?: StructuredLoggerService,
  ) {}

  async verifyWhatsAppChallenge(
    tenantSlug: string,
    mode: string,
    challenge: string,
    verifyToken: string,
  ): Promise<string | null> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { slug: tenantSlug },
    });
    if (!tenant) return null;

    const meta = (tenant.metadata ?? {}) as TenantMeta;
    const stored = meta.whatsappConfig?.verifyToken;
    return mode === 'subscribe' && constantTimeEqual(verifyToken, stored)
      ? challenge
      : null;
  }

  async handleWhatsAppMessage(
    tenantSlug: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const entry = (payload.entry as Record<string, unknown>[])?.[0];
    const change = (entry?.changes as Record<string, unknown>[])?.[0];
    const value = change?.value as Record<string, unknown> | undefined;
    const messages = value?.messages as Record<string, unknown>[] | undefined;

    // Delivery/read status events are intentionally synchronous no-ops.
    if (!messages?.length) return;

    const msg = messages[0];
    const msgType = msg.type;
    if (msgType !== 'text' && msgType !== 'audio') return;

    const externalId =
      typeof msg.id === 'string' && msg.id.length > 0 ? msg.id : null;
    const from =
      typeof msg.from === 'string' && msg.from.length > 0 ? msg.from : null;
    if (!externalId || !from) {
      throw new BadRequestException('Webhook sem id ou remetente da mensagem.');
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { slug: tenantSlug },
    });
    if (!tenant) {
      this.logger.warn(
        `Webhook de WhatsApp para tenant desconhecido: ${tenantSlug}`,
      );
      return;
    }

    const waConfig = ((tenant.metadata ?? {}) as TenantMeta).whatsappConfig as
      | WhatsAppConfig
      | undefined;
    const shouldProcess = this.startsAgent(tenant.vertical, waConfig);
    this.observability?.enrich({
      tenantId: tenant.id,
      vertical: tenant.vertical,
    });

    // A prior attempt may have committed the Message and failed only while
    // adding the BullMQ job. Redelivery must retry that same Message/jobId.
    const existing = await this.findExisting(externalId);
    if (existing) {
      await this.retryExistingIfOwned(
        existing,
        tenant.id,
        tenant.vertical,
        waConfig,
      );
      return;
    }

    const allowedPhones = waConfig?.allowedPhones;
    if (allowedPhones?.length) {
      const alternative = this.brPhoneAlternative(from);
      const permitted = allowedPhones.some(
        (phone) => phone === from || (alternative && phone === alternative),
      );
      if (!permitted) return;
    }

    const alternative = this.brPhoneAlternative(from);
    let contact = await this.prisma.contact.findFirst({
      where: {
        tenantId: tenant.id,
        phone: alternative ? { in: [from, alternative] } : from,
      },
    });
    if (!contact) {
      const contacts = value?.contacts as Record<string, unknown>[] | undefined;
      const profile = contacts?.[0]?.profile as
        | Record<string, string>
        | undefined;
      contact = await this.prisma.contact.create({
        data: {
          tenantId: tenant.id,
          name: profile?.name ?? from,
          phone: from,
        },
      });
    }

    let conversation = await this.prisma.conversation.findFirst({
      where: {
        tenantId: tenant.id,
        contactId: contact.id,
        channel: ConversationChannel.WHATSAPP,
        status: 'open',
      },
    });
    if (!conversation) {
      conversation = await this.prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          contactId: contact.id,
          channel: ConversationChannel.WHATSAPP,
          status: 'open',
        },
      });
    }

    let content: string;
    let metadata: Record<string, unknown> | undefined;
    if (msgType === 'text') {
      content = (
        (msg.text as Record<string, string> | undefined)?.body ?? ''
      ).trim();
      if (!content) {
        throw new BadRequestException('Mensagem de texto vazia.');
      }
    } else {
      const mediaId = (msg.audio as Record<string, string> | undefined)?.id;
      if (!mediaId) {
        throw new BadRequestException('Mensagem de áudio sem media id.');
      }
      // Download and transcription belong to the worker. Redis receives only
      // Message.id; this provider id remains in the authoritative DB row.
      content = '[Áudio recebido — transcrição pendente]';
      metadata = {
        source: 'whatsapp',
        messageType: 'audio',
        mediaId,
        transcriptionPending: true,
      };
    }

    let inboundMessageId: string;
    const activeContext = this.observability?.snapshot();
    const correlationId = activeContext?.correlationId ?? randomUUID();
    const traceId = activeContext?.traceId ?? randomBytes(16).toString('hex');
    try {
      const created = await this.prisma.message.create({
        data: {
          conversationId: conversation.id,
          senderType: MessageSenderType.CONTACT,
          content,
          externalId,
          correlationId,
          traceId,
          ...(shouldProcess ? this.processing.initialProcessingData() : {}),
          ...(metadata ? { metadata: metadata as Prisma.InputJsonValue } : {}),
        },
        select: { id: true },
      });
      inboundMessageId = created.id;
    } catch (error: unknown) {
      if ((error as { code?: string })?.code !== 'P2002') throw error;

      // A concurrent delivery won the unique externalId insert. Both
      // handlers converge on the same Message and stable BullMQ job.
      const raced = await this.findExisting(externalId);
      if (!raced) throw error;
      await this.retryExistingIfOwned(
        raced,
        tenant.id,
        tenant.vertical,
        waConfig,
      );
      return;
    }

    this.observability?.enrich({
      correlationId,
      traceId,
      requestId: inboundMessageId,
      messageId: inboundMessageId,
      conversationId: conversation.id,
      tenantId: tenant.id,
      vertical: tenant.vertical,
    });
    await this.events?.record({
      tenantId: tenant.id,
      conversationId: conversation.id,
      messageId: inboundMessageId,
      requestId: inboundMessageId,
      correlationId,
      traceId,
      vertical: tenant.vertical,
      eventCode: 'webhook.message.persisted',
      stage: 'webhook',
      outcome: 'success',
      attributes: { source: 'whatsapp' },
    });
    this.structured?.info('webhook.message.persisted', 'webhook', 'success', {
      tenantId: tenant.id,
      conversationId: conversation.id,
      messageId: inboundMessageId,
      requestId: inboundMessageId,
      correlationId,
      traceId,
      vertical: tenant.vertical,
      attributes: { source: 'whatsapp' },
    });

    await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: { updatedAt: new Date() },
    });

    if (shouldProcess) {
      await this.enqueueOrThrow({
        messageId: inboundMessageId,
        conversationId: conversation.id,
        tenantId: tenant.id,
      });
    }
  }

  private async findExisting(
    externalId: string,
  ): Promise<ExistingInboundMessage | null> {
    return this.prisma.message.findUnique({
      where: { externalId },
      select: {
        id: true,
        conversationId: true,
        correlationId: true,
        traceId: true,
        conversation: { select: { tenantId: true } },
      },
    });
  }

  private async retryExistingIfOwned(
    message: ExistingInboundMessage,
    tenantId: string,
    vertical: string,
    waConfig: WhatsAppConfig | undefined,
  ): Promise<void> {
    // externalId is globally unique. A delivery under another tenant slug
    // must not reveal or enqueue the original tenant's Message.
    if (message.conversation.tenantId !== tenantId) return;
    if (!this.startsAgent(vertical, waConfig)) return;

    this.observability?.enrich({
      correlationId: message.correlationId ?? undefined,
      traceId: message.traceId ?? undefined,
      requestId: message.id,
      messageId: message.id,
      conversationId: message.conversationId,
      tenantId,
      vertical,
    });
    await this.events?.record({
      tenantId,
      conversationId: message.conversationId,
      messageId: message.id,
      requestId: message.id,
      correlationId: message.correlationId ?? undefined,
      traceId: message.traceId ?? undefined,
      vertical,
      eventCode: 'webhook.delivery.duplicate',
      stage: 'webhook',
      outcome: 'replay',
      attributes: { source: 'whatsapp' },
    });

    await this.enqueueOrThrow({
      messageId: message.id,
      conversationId: message.conversationId,
      tenantId,
    });
  }

  private startsAgent(
    vertical: string,
    waConfig: WhatsAppConfig | undefined,
  ): boolean {
    return (
      (vertical === 'HEALTHCARE' || vertical === 'EDUCATION') &&
      waConfig?.enabled === true &&
      Boolean(waConfig.phoneNumberId && waConfig.apiToken)
    );
  }

  private async enqueueOrThrow(params: {
    messageId: string;
    conversationId: string;
    tenantId: string;
  }): Promise<void> {
    try {
      await this.agentQueue.enqueueInboundMessage(params);
    } catch {
      // BullMQ/ioredis throw several concrete error classes. They all mean
      // the same HTTP contract here: no 200 until Redis confirms the job.
      await this.events?.record({
        ...params,
        requestId: params.messageId,
        eventCode: 'webhook.enqueue.failed',
        stage: 'webhook',
        outcome: 'failure',
        errorCode: 'WEBHOOK_ENQUEUE_FAILED',
      });
      this.structured?.error(
        'webhook.enqueue.failed',
        'webhook',
        'WEBHOOK_ENQUEUE_FAILED',
        { ...params, requestId: params.messageId },
      );
      throw new WebhookEnqueueError();
    }
  }

  private brPhoneAlternative(phone: string): string | null {
    const digits = phone.replace(/\D/g, '');
    if (!digits.startsWith('55')) return null;

    const local = digits.slice(2);
    if (local.length === 11 && local[2] === '9') {
      return `55${local.slice(0, 2)}${local.slice(3)}`;
    }
    if (local.length === 10) {
      return `55${local.slice(0, 2)}9${local.slice(2)}`;
    }
    return null;
  }
}
