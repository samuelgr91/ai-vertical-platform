import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { ConversationChannel, MessageSenderType } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { AgentQueueService } from '../queue/agent-queue.service';
import type { TenantMeta } from '../tenants/tenants.service';

/**
 * Point 4 — the message was stored but could not be queued.
 *
 * 503 tells Meta to redeliver. The stored Message is intentionally kept: the
 * redelivery finds it by externalId and enqueues that same row under the same
 * stable jobId, so a retry never produces a second Message or a second
 * execution.
 */
export class WebhookEnqueueError extends HttpException {
  constructor() {
    super(
      {
        code: 'WEBHOOK_ENQUEUE_FAILED',
        message: 'Mensagem registrada, mas não foi possível enfileirar o processamento.',
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}

interface AgentRouteResult {
  reply: string;
  needsHandoff?: boolean;
  handoffReason?: string | null;
}

const WHATSAPP_MAX_TEXT = 4096;
const WHATSAPP_CHUNK_TARGET = 4000;

export function chunkForWhatsApp(text: string): string[] {
  if (text.length <= WHATSAPP_MAX_TEXT) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > WHATSAPP_MAX_TEXT) {
    const window = rest.slice(0, WHATSAPP_CHUNK_TARGET);
    const breakAt =
      Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('. '), window.lastIndexOf(' '));
    const cut = breakAt > WHATSAPP_CHUNK_TARGET / 2 ? breakAt : WHATSAPP_CHUNK_TARGET;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length) out.push(rest);
  return out;
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly httpService: HttpService,
    private readonly config: ConfigService,
    private readonly agentQueue: AgentQueueService,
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
      const msgType = msg.type as string;
      if (msgType !== 'text' && msgType !== 'audio') return;

      // Idempotency: Meta delivers at-least-once. If this id was already
      // processed, do nothing. The Message.externalId unique index is the
      // ultimate guard; this check just avoids the redundant agent call.
      const externalId = msg.id as string | undefined;
      if (externalId) {
        const already = await this.prisma.message.findUnique({
          where: { externalId },
          select: { id: true },
        });
        if (already) {
          this.logger.log(`[Webhook dedup] msg ${externalId} already processed — skipping`);
          return;
        }
      }

      // `from` comes from Meta as E.164 without +, e.g. "553196215276"
      const from = msg.from as string;
      const rawText = msgType === 'text' ? ((msg.text as Record<string, string>)?.body ?? '') : '';
      const contacts = value?.contacts as Record<string, unknown>[] | undefined;
      const contactName = (contacts?.[0]?.profile as Record<string, string>)?.name ?? from;

      const tenant = await this.prisma.tenant.findUnique({ where: { slug: tenantSlug } });
      if (!tenant) {
        this.logger.warn(`WhatsApp message for unknown tenant slug: ${tenantSlug}`);
        return;
      }

      // Phone whitelist — if configured, only listed numbers reach the bot
      const metaEarly = (tenant.metadata ?? {}) as TenantMeta;
      const allowedPhones = metaEarly.whatsappConfig?.allowedPhones;
      if (allowedPhones && allowedPhones.length > 0) {
        const altCheck = this._brPhoneAlternative(from);
        const permitted = allowedPhones.some((p) => p === from || (altCheck && p === altCheck));
        if (!permitted) {
          this.logger.log(`[Whitelist] ${from} not in allowedPhones — ignored`);
          return;
        }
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

      // Point 4: history is NOT loaded here any more — the worker builds it
      // right before calling the agent, so the request stays light.
      const meta = (tenant.metadata ?? {}) as TenantMeta;
      const waConfig = meta.whatsappConfig;

      // Resolve message text — transcribe audio if needed
      let messageText = rawText;
      let isAudio = false;
      if (msgType === 'audio' && waConfig?.apiToken) {
        const mediaId = (msg.audio as Record<string, string>)?.id;
        if (mediaId) {
          const isEducation = tenant.vertical === 'EDUCATION';
          const result = await this._processWhatsAppAudio(mediaId, waConfig.apiToken, tenant.id, contact.id, isEducation);
          if (result) {
            messageText = result;
            isAudio = true;
          } else {
            messageText = '[Áudio recebido — não foi possível transcrever]';
          }
        }
      }

      if (!messageText) return; // nothing to process

      // The stored Message id becomes the request_id propagated to the AI
      // service (Point 3). It is stable across redeliveries of this same
      // message — externalId dedup above already stops true duplicates — so
      // the idempotency keys derived from it stay stable too.
      let inboundMessageId: string;
      try {
        const created = await this.prisma.message.create({
          data: {
            conversationId: conversation.id,
            senderType: MessageSenderType.CONTACT,
            content: messageText,
            externalId: externalId ?? null,
          },
          select: { id: true },
        });
        inboundMessageId = created.id;
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code;
        if (code === 'P2002') {
          // Concurrent redelivery beat the dedup check. Treat as no-op.
          this.logger.log(`[Webhook dedup] race: msg ${externalId} inserted by parallel handler`);
          return;
        }
        throw err;
      }

      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { updatedAt: new Date() },
      });

      this.logger.log(`WhatsApp ${isAudio ? 'audio' : 'text'} message from ${from} (tenant: ${tenantSlug}) saved`);

      // ── Point 4: hand the heavy work to the worker ────────────────────
      //
      // Everything slow and external — history, the AI service, LangGraph,
      // the LLM and the WhatsApp reply — now happens in the worker process.
      // This request ends as soon as Redis has durably accepted the job.
      //
      // Only the path that actually starts the agent is enqueued; a tenant
      // without WhatsApp enabled still just stores the message.
      if (waConfig?.enabled && waConfig.phoneNumberId && waConfig.apiToken) {
        // Throws on failure. The caller must NOT report success to Meta when
        // nothing will ever process the message; the Message row stays, so a
        // redelivery of the same externalId enqueues it again under the same
        // stable jobId instead of creating a second one.
        await this.agentQueue.enqueueInboundMessage({
          messageId: inboundMessageId,
          conversationId: conversation.id,
          tenantId: tenant.id,
        });
      }
    } catch (err: unknown) {
      // Enqueue failures must reach the controller so Meta sees a retryable
      // error. Parse problems stay swallowed, as before: a malformed payload
      // is not worth a redelivery.
      if (err instanceof WebhookEnqueueError) throw err;
      if (err instanceof ServiceUnavailableException) {
        throw new WebhookEnqueueError();
      }
      this.logger.warn(`WhatsApp payload parse error: ${String(err)}`);
    }
  }

  private async _callEducationAgent(
    tenantId: string,
    contactId: string,
    message: string,
    conversationId: string,
    history: { role: string; content: string }[],
  ): Promise<AgentRouteResult | null> {
    const aiUrl = this.config.get<string>('AI_SERVICE_URL', 'http://localhost:8000');
    try {
      const { data } = await this.httpService.axiosRef.post(
        `${aiUrl}/tutor/run`,
        { message, contact_id: contactId, tenant_id: tenantId, conversation_id: conversationId, history },
        { timeout: 60_000 },
      );
      const reply = (data as { reply?: string }).reply ?? null;
      return reply ? { reply } : null;
    } catch (err: unknown) {
      this.logger.warn(`Tutor agent call failed: ${String(err)}`);
      return null;
    }
  }

  private async _processWhatsAppAudio(
    mediaId: string,
    apiToken: string,
    tenantId: string,
    contactId: string,
    analyzeAccent: boolean,
  ): Promise<string | null> {
    try {
      // Step 1: resolve media URL from Meta
      const metaResp = await this.httpService.axiosRef.get(
        `https://graph.facebook.com/v19.0/${mediaId}`,
        { headers: { Authorization: `Bearer ${apiToken}` }, timeout: 10_000 },
      );
      const mediaUrl = (metaResp.data as { url?: string }).url;
      if (!mediaUrl) return null;

      // Step 2: download binary
      const dlResp = await this.httpService.axiosRef.get<ArrayBuffer>(mediaUrl, {
        headers: { Authorization: `Bearer ${apiToken}` },
        responseType: 'arraybuffer',
        timeout: 30_000,
      });
      const audioBase64 = Buffer.from(dlResp.data).toString('base64');
      const aiUrl = this.config.get<string>('AI_SERVICE_URL', 'http://localhost:8000');

      if (analyzeAccent) {
        // Education vertical: GPT-4o audio — transcript + accent analysis
        const { data } = await this.httpService.axiosRef.post(
          `${aiUrl}/audio/analyze`,
          { audio_base64: audioBase64, filename: 'audio.ogg', tenant_id: tenantId, contact_id: contactId },
          { timeout: 90_000 },
        );
        const r = data as { transcript?: string; accent?: string; fluency_score?: number; pronunciation_notes?: string; positive_feedback?: string };
        if (!r.transcript) return null;
        this.logger.log(`[GPT-4o Audio] contact ${contactId}: accent="${r.accent}" fluency=${r.fluency_score}`);
        return [
          `[Áudio transcrito]: ${r.transcript}`,
          `[Sotaque detectado]: ${r.accent ?? 'desconhecido'}`,
          `[Fluência]: ${r.fluency_score ?? '?'}/10`,
          `[Pronúncia]: ${r.pronunciation_notes ?? ''}`,
          `[Pontos positivos]: ${r.positive_feedback ?? ''}`,
        ].join('\n');
      } else {
        // Other verticals: Whisper only
        const { data } = await this.httpService.axiosRef.post(
          `${aiUrl}/audio/transcribe`,
          { audio_base64: audioBase64, filename: 'audio.ogg', tenant_id: tenantId, contact_id: contactId },
          { timeout: 60_000 },
        );
        const transcript = (data as { transcript?: string }).transcript ?? null;
        if (transcript) {
          this.logger.log(`[Whisper] contact ${contactId}: "${transcript.slice(0, 80)}"`);
        }
        return transcript;
      }
    } catch (err: unknown) {
      this.logger.warn(`Audio processing failed: ${String(err)}`);
      return null;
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
