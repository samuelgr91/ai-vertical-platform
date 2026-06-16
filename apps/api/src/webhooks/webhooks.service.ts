import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { ConversationChannel, MessageSenderType } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import type { TenantMeta } from '../tenants/tenants.service';

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly httpService: HttpService,
    private readonly config: ConfigService,
  ) {}

  async verifyWhatsAppChallenge(
    tenantSlug: string,
    mode: string,
    challenge: string,
    verifyToken: string,
  ): Promise<string | null> {
    const tenant = await this.prisma.tenant.findUnique({ where: { slug: tenantSlug } });
    if (!tenant) return null;

    const meta = (tenant.metadata ?? {}) as TenantMeta;
    const stored = meta.whatsappConfig?.verifyToken;

    if (mode === 'subscribe' && stored && stored === verifyToken) {
      return challenge;
    }
    return null;
  }

  async handleWhatsAppMessage(
    tenantSlug: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      const entry = (payload.entry as Record<string, unknown>[])?.[0];
      const change = (entry?.changes as Record<string, unknown>[])?.[0];
      const value = change?.value as Record<string, unknown> | undefined;

      const messages = value?.messages as Record<string, unknown>[] | undefined;
      if (!messages || messages.length === 0) return; // status update, not a message

      const msg = messages[0];
      if (msg.type !== 'text') return; // only handle text for now

      // `from` comes from Meta as E.164 without +, e.g. "553196215276"
      const from = msg.from as string;
      const messageText = (msg.text as Record<string, string>)?.body ?? '';
      const contacts = value?.contacts as Record<string, unknown>[] | undefined;
      const contactName = (contacts?.[0]?.profile as Record<string, string>)?.name ?? from;

      const tenant = await this.prisma.tenant.findUnique({ where: { slug: tenantSlug } });
      if (!tenant) {
        this.logger.warn(`WhatsApp message for unknown tenant slug: ${tenantSlug}`);
        return;
      }

      // Find or create contact — single query with OR for both phone variants
      const alt = this._brPhoneAlternative(from);
      let contact = await this.prisma.contact.findFirst({
        where: { tenantId: tenant.id, phone: alt ? { in: [from, alt] } : from },
      });
      if (!contact) {
        // Store exactly what Meta sends — already normalized E.164 without +
        contact = await this.prisma.contact.create({
          data: { tenantId: tenant.id, name: contactName, phone: from },
        });
      }

      // Find or create open WhatsApp conversation
      let conversation = await this.prisma.conversation.findFirst({
        where: { tenantId: tenant.id, contactId: contact.id, channel: ConversationChannel.WHATSAPP, status: 'open' },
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

      // Build history BEFORE saving current message so it is not included twice
      const meta = (tenant.metadata ?? {}) as TenantMeta;
      const waConfig = meta.whatsappConfig;
      const history = (waConfig?.enabled && waConfig.phoneNumberId && waConfig.apiToken)
        ? await this._buildHistory(conversation.id)
        : [];

      await this.prisma.message.create({
        data: {
          conversationId: conversation.id,
          senderType: MessageSenderType.CONTACT,
          content: messageText,
        },
      });

      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { updatedAt: new Date() },
      });

      this.logger.log(`WhatsApp message from ${from} (tenant: ${tenantSlug}) saved`);

      // Route to vertical agent if WhatsApp is configured
      if (waConfig?.enabled && waConfig.phoneNumberId && waConfig.apiToken) {
        const reply = await this._routeToVerticalAgent(
          tenant.vertical,
          tenant.id,
          contact.id,
          messageText,
          conversation.id,
          history,
        );
        if (reply) {
          await this.prisma.message.create({
            data: {
              conversationId: conversation.id,
              senderType: MessageSenderType.AGENT,
              content: reply,
            },
          });
          await this._sendWhatsAppText(waConfig.phoneNumberId, waConfig.apiToken, from, reply);
          this.logger.log(`Vertical agent reply sent to ${from}`);
        }
      }
    } catch (err: unknown) {
      this.logger.warn(`WhatsApp payload parse error: ${String(err)}`);
    }
  }

  private async _buildHistory(conversationId: string, limit = 10): Promise<{ role: string; content: string }[]> {
    const msgs = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { senderType: true, content: true },
    });
    return msgs.reverse().map((m) => ({
      role: m.senderType === MessageSenderType.CONTACT ? 'user' : 'assistant',
      content: m.content,
    }));
  }

  private async _routeToVerticalAgent(
    vertical: string,
    tenantId: string,
    contactId: string,
    message: string,
    conversationId: string,
    history: unknown[],
  ): Promise<string | null> {
    switch (vertical) {
      case 'HEALTHCARE':
        return this._callReceptionistAgent(tenantId, contactId, message, conversationId, history as { role: string; content: string }[]);
      case 'EDUCATION':
        return this._callEducationAgent(tenantId, contactId, message, conversationId, history);
      default:
        this.logger.log(`[VerticalRouter] No agent configured for vertical "${vertical}" (tenant ${tenantId})`);
        return null;
    }
  }

  private async _callEducationAgent(tenantId: string, contactId: string, message: string, conversationId: string, history: unknown[]): Promise<string> {
    this.logger.log(`[VerticalRouter] EDUCATION vertical not yet implemented for tenant ${tenantId}`);
    return 'Vertical não implementada ainda.';
  }

  private async _callReceptionistAgent(
    tenantId: string,
    contactId: string,
    message: string,
    conversationId: string,
    history: { role: string; content: string }[] = [],
  ): Promise<string | null> {
    const aiUrl = this.config.get<string>('AI_SERVICE_URL', 'http://localhost:8000');
    try {
      const { data } = await this.httpService.axiosRef.post(
        `${aiUrl}/recepcionista/run`,
        { message, contact_id: contactId, tenant_id: tenantId, conversation_id: conversationId, history },
        { timeout: 60_000 },
      );
      return (data as { reply?: string }).reply ?? null;
    } catch (err: unknown) {
      this.logger.warn(`Receptionist agent call failed: ${String(err)}`);
      return null;
    }
  }

  private async _sendWhatsAppText(
    phoneNumberId: string,
    token: string,
    to: string,
    text: string,
  ): Promise<void> {
    try {
      await this.httpService.axiosRef.post(
        `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: text },
        },
        {
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          timeout: 10_000,
        },
      );
    } catch (err: unknown) {
      const axiosErr = err as { response?: { data?: unknown; status?: number } };
      this.logger.warn(`WhatsApp send failed: ${String(err)} | status: ${axiosErr?.response?.status} | body: ${JSON.stringify(axiosErr?.response?.data)}`);
    }
  }

  /**
   * Brazilian mobile numbers may arrive with or without the mandatory 9th digit.
   * Meta sends the number as the user registered; some older accounts omit the 9.
   *
   * Format from Meta: "553196215276" (55 + DDD 2 digits + 8-or-9 digits)
   * - 12 digits → has 9th digit (55 + DDD + 9XXXXXXX)
   * - 11 digits → missing 9th digit (55 + DDD + 8-digit old)
   *
   * Returns the alternative form (with or without 9) for fallback DB lookup.
   * Returns null if the number is not a recognizable Brazilian mobile format.
   */
  private _brPhoneAlternative(phone: string): string | null {
    const digits = phone.replace(/\D/g, '');
    if (!digits.startsWith('55')) return null;

    const local = digits.slice(2); // remove country code
    if (local.length === 11 && local[2] === '9') {
      // Has 9th digit → return version without it: 55 + DDD(2) + last 8
      return '55' + local.slice(0, 2) + local.slice(3);
    }
    if (local.length === 10) {
      // Missing 9th digit → return version with it inserted after DDD
      return '55' + local.slice(0, 2) + '9' + local.slice(2);
    }
    return null;
  }
}
