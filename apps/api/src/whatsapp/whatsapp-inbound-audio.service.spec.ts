import type { HttpService } from '@nestjs/axios';
import type { ConfigService } from '@nestjs/config';
import { WhatsAppInboundAudioService } from './whatsapp-inbound-audio.service';

describe('WhatsAppInboundAudioService', () => {
  const internalToken = 'internal-test-token-with-at-least-32-chars';

  function build() {
    const http = {
      axiosRef: {
        get: jest
          .fn()
          .mockResolvedValueOnce({ data: { url: 'https://media.test/file' } })
          .mockResolvedValueOnce({ data: Buffer.from('audio') }),
        post: jest.fn(),
      },
    };
    const config = {
      get: jest.fn((key: string, fallback?: string) =>
        key === 'INTERNAL_SERVICE_TOKEN' ? internalToken : fallback,
      ),
    };
    return {
      service: new WhatsAppInboundAudioService(
        http as unknown as HttpService,
        config as unknown as ConfigService,
      ),
      http,
    };
  }

  it('uses transcription for healthcare audio without exposing it to the webhook', async () => {
    const { service, http } = build();
    http.axiosRef.post.mockResolvedValue({ data: { transcript: 'olá' } });

    await expect(
      service.transcribe({
        mediaId: 'media-1',
        apiToken: 'secret-token',
        tenantId: 'tenant-1',
        contactId: 'contact-1',
        analyzeAccent: false,
      }),
    ).resolves.toBe('olá');

    expect(http.axiosRef.post).toHaveBeenCalledWith(
      'http://localhost:8000/audio/transcribe',
      expect.objectContaining({
        tenant_id: 'tenant-1',
        contact_id: 'contact-1',
      }),
      {
        headers: { 'x-internal-token': internalToken },
        timeout: 60_000,
      },
    );
  });

  it('preserves education accent analysis in the worker', async () => {
    const { service, http } = build();
    http.axiosRef.post.mockResolvedValue({
      data: {
        transcript: 'hello',
        accent: 'Brazilian',
        fluency_score: 8,
        pronunciation_notes: 'th',
        positive_feedback: 'ritmo',
      },
    });

    const result = await service.transcribe({
      mediaId: 'media-2',
      apiToken: 'secret-token',
      tenantId: 'tenant-1',
      contactId: 'contact-1',
      analyzeAccent: true,
    });

    expect(http.axiosRef.post).toHaveBeenCalledWith(
      'http://localhost:8000/audio/analyze',
      expect.objectContaining({
        tenant_id: 'tenant-1',
        contact_id: 'contact-1',
      }),
      {
        headers: { 'x-internal-token': internalToken },
        timeout: 90_000,
      },
    );
    expect(result).toContain('[Áudio transcrito]: hello');
    expect(result).toContain('[Fluência]: 8/10');
  });
});
