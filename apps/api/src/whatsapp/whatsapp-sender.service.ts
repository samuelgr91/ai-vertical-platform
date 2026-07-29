import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';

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
 * Behaviour is unchanged: chunked, ordered, and a failed chunk stops the
 * sequence rather than scrambling the message.
 */
@Injectable()
export class WhatsAppSenderService {
  private readonly logger = new Logger(WhatsAppSenderService.name);

  constructor(private readonly httpService: HttpService) {}

  async sendText(
    phoneNumberId: string,
    token: string,
    to: string,
    text: string,
  ): Promise<boolean> {
    const chunks = chunkForWhatsApp(text);
    for (let i = 0; i < chunks.length; i++) {
      try {
        await this.httpService.axiosRef.post(
          `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
          {
            messaging_product: 'whatsapp',
            to,
            type: 'text',
            text: { body: chunks[i] },
          },
          {
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            timeout: 10_000,
          },
        );
      } catch (err: unknown) {
        const axiosErr = err as {
          response?: { data?: unknown; status?: number };
        };
        // Never log the token or the full payload — only what is needed to
        // diagnose the delivery.
        this.logger.warn(
          `WhatsApp send failed (chunk ${i + 1}/${chunks.length}, ${chunks[i].length} chars): ` +
            `status ${axiosErr?.response?.status}`,
        );
        return false;
      }
      if (i < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    return true;
  }
}
