import { Injectable, Logger } from '@nestjs/common';
import { ConversationChannel, MessageSenderType } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import type { TenantMeta } from '../tenants/tenants.service';

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(private readonly prisma: PrismaService) {}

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

      const from = msg.from as string;
      const messageText = (msg.text as Record<string, string>)?.body ?? '';
      const contacts = value?.contacts as Record<string, unknown>[] | undefined;
      const contactName = (contacts?.[0]?.profile as Record<string, string>)?.name ?? from;

      const tenant = await this.prisma.tenant.findUnique({ where: { slug: tenantSlug } });
      if (!tenant) {
        this.logger.warn(`WhatsApp message for unknown tenant slug: ${tenantSlug}`);
        return;
      }

      // Find or create contact by phone
      let contact = await this.prisma.contact.findFirst({
        where: { tenantId: tenant.id, phone: from },
      });
      if (!contact) {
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
    } catch (err: unknown) {
      this.logger.warn(`WhatsApp payload parse error: ${String(err)}`);
    }
  }
}
