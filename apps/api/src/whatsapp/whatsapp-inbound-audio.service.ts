import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Heavy inbound-audio work used only by the separate worker process.
 *
 * The webhook stores the provider media id and returns after enqueue. This
 * service later downloads the binary and asks the AI service to transcribe
 * it, keeping Meta downloads, Whisper and accent analysis off the HTTP path.
 */
@Injectable()
export class WhatsAppInboundAudioService {
  private readonly logger = new Logger(WhatsAppInboundAudioService.name);

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
  ) {}

  async transcribe(params: {
    mediaId: string;
    apiToken: string;
    tenantId: string;
    contactId: string;
    analyzeAccent: boolean;
  }): Promise<string | null> {
    try {
      const metadataResponse = await this.http.axiosRef.get(
        `https://graph.facebook.com/v19.0/${params.mediaId}`,
        {
          headers: { Authorization: `Bearer ${params.apiToken}` },
          timeout: 10_000,
        },
      );
      const mediaUrl = (metadataResponse.data as { url?: string }).url;
      if (!mediaUrl) return null;

      const download = await this.http.axiosRef.get<ArrayBuffer>(mediaUrl, {
        headers: { Authorization: `Bearer ${params.apiToken}` },
        responseType: 'arraybuffer',
        timeout: 30_000,
      });
      const audioBase64 = Buffer.from(download.data).toString('base64');
      const aiUrl = this.config.get<string>(
        'AI_SERVICE_URL',
        'http://localhost:8000',
      );
      const internalToken = this.config.get<string>('INTERNAL_SERVICE_TOKEN');
      if (!internalToken) {
        this.logger.warn(
          'Falha ao processar áudio recebido (autenticação interna indisponível)',
        );
        return null;
      }
      const internalHeaders = { 'x-internal-token': internalToken };

      if (params.analyzeAccent) {
        const response = await this.http.axiosRef.post<{
          transcript?: string;
          accent?: string;
          fluency_score?: number;
          pronunciation_notes?: string;
          positive_feedback?: string;
        }>(
          `${aiUrl}/audio/analyze`,
          {
            audio_base64: audioBase64,
            filename: 'audio.ogg',
            tenant_id: params.tenantId,
            contact_id: params.contactId,
          },
          { headers: internalHeaders, timeout: 90_000 },
        );
        const result = response.data;
        if (!result.transcript) return null;
        return [
          `[Áudio transcrito]: ${result.transcript}`,
          `[Sotaque detectado]: ${result.accent ?? 'desconhecido'}`,
          `[Fluência]: ${result.fluency_score ?? '?'}/10`,
          `[Pronúncia]: ${result.pronunciation_notes ?? ''}`,
          `[Pontos positivos]: ${result.positive_feedback ?? ''}`,
        ].join('\n');
      }

      const response = await this.http.axiosRef.post<{
        transcript?: string;
      }>(
        `${aiUrl}/audio/transcribe`,
        {
          audio_base64: audioBase64,
          filename: 'audio.ogg',
          tenant_id: params.tenantId,
          contact_id: params.contactId,
        },
        { headers: internalHeaders, timeout: 60_000 },
      );
      return response.data.transcript ?? null;
    } catch (error: unknown) {
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      // Do not log provider URLs, tokens, binary data or transcripts.
      this.logger.warn(
        `Falha ao processar áudio recebido${status ? ` (HTTP ${status})` : ''}`,
      );
      return null;
    }
  }
}
