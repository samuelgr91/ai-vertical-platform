import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';

export type WhatsAppSendOutcome =
  | 'sent'
  | 'retryable_failure'
  | 'permanent_failure'
  | 'ambiguous_failure';

export interface WhatsAppChunkSendResult {
  outcome: WhatsAppSendOutcome;
  providerMessageId?: string;
  errorCode?: string;
}

/**
 * WhatsApp text.body has a hard 4096-character limit; anything longer is
 * rejected with HTTP 400 and the patient receives nothing. Split on
 * paragraph/line boundaries so a long doctor list or RAG passthrough still
 * arrives, in order.
 */
export function chunkForWhatsApp(text: string, limit = 4000): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n\n', limit);
    if (cut < limit * 0.5) cut = remaining.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = remaining.lastIndexOf(' ', limit);
    if (cut <= 0) cut = limit;
    chunks.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Point 4 — outbound WhatsApp delivery, extracted from WebhooksService.
 *
 * The send moved out of the HTTP request into the worker, so both processes
 * need it. Keeping it private to the webhook service would have forced the
 * worker to duplicate the chunking and error handling.
 *
 * Point 5 adds a structured outcome per chunk so the durable delivery ledger
 * can retry only failures known to be safe and refuse ambiguous resends.
 */
@Injectable()
export class WhatsAppSenderService {
  private readonly logger = new Logger(WhatsAppSenderService.name);

  constructor(private readonly httpService: HttpService) {}

  /**
   * Sends exactly one persisted delivery chunk and classifies whether a retry
   * is safe. A timeout after the request left this process is ambiguous: the
   * provider may have accepted it, so retrying would risk a duplicate.
   */
  async sendChunk(
    phoneNumberId: string,
    token: string,
    to: string,
    text: string,
  ): Promise<WhatsAppChunkSendResult> {
    try {
      const response = await this.httpService.axiosRef.post<{
        messages?: { id?: string }[];
      }>(
        `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
        {
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: text },
        },
        {
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          timeout: 10_000,
        },
      );
      return {
        outcome: 'sent',
        providerMessageId: response.data.messages?.[0]?.id,
      };
    } catch (err: unknown) {
      const axiosErr = err as {
        code?: string;
        response?: { status?: number };
      };
      const status = axiosErr.response?.status;
      const code = axiosErr.code;
      let outcome: WhatsAppSendOutcome;
      if (
        status === 408 ||
        status === 429 ||
        (typeof status === 'number' && status >= 500)
      ) {
        outcome = 'retryable_failure';
      } else if (typeof status === 'number') {
        outcome = 'permanent_failure';
      } else if (
        code === 'ECONNREFUSED' ||
        code === 'ENOTFOUND' ||
        code === 'EAI_AGAIN'
      ) {
        outcome = 'retryable_failure';
      } else {
        outcome = 'ambiguous_failure';
      }

      // Never log token, recipient or text. Status/code are sufficient.
      this.logger.warn(
        `WhatsApp chunk failed: outcome=${outcome}, status=${status ?? 'none'}, code=${code ?? 'none'}`,
      );
      return {
        outcome,
        errorCode:
          typeof status === 'number'
            ? `HTTP_${status}`
            : code
              ? `NETWORK_${code}`
              : 'NETWORK_UNKNOWN',
      };
    }
  }

  async sendText(
    phoneNumberId: string,
    token: string,
    to: string,
    text: string,
  ): Promise<boolean> {
    const chunks = chunkForWhatsApp(text);
    for (let i = 0; i < chunks.length; i++) {
      const result = await this.sendChunk(phoneNumberId, token, to, chunks[i]);
      if (result.outcome !== 'sent') return false;
      if (i < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    return true;
  }
}
