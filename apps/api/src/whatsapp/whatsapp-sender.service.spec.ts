import type { HttpService } from '@nestjs/axios';
import {
  chunkForWhatsApp,
  WhatsAppSenderService,
} from './whatsapp-sender.service';

function build() {
  const post = jest.fn();
  const http = {
    axiosRef: { post },
  } as unknown as HttpService;
  return { service: new WhatsAppSenderService(http), post };
}

describe('WhatsAppSenderService delivery classification', () => {
  it('returns the provider message id after a confirmed send', async () => {
    const { service, post } = build();
    post.mockResolvedValue({ data: { messages: [{ id: 'wamid-out-1' }] } });

    await expect(
      service.sendChunk('phone-id', 'secret', '5511999999999', 'olá'),
    ).resolves.toEqual({
      outcome: 'sent',
      providerMessageId: 'wamid-out-1',
    });
  });

  it.each([408, 429, 500, 503])(
    'classifies HTTP %s as safely retryable',
    async (status) => {
      const { service, post } = build();
      post.mockRejectedValue({ response: { status } });

      await expect(
        service.sendChunk('phone-id', 'secret', '5511999999999', 'olá'),
      ).resolves.toEqual({
        outcome: 'retryable_failure',
        errorCode: `HTTP_${status}`,
      });
    },
  );

  it.each([400, 401, 403, 404])(
    'classifies HTTP %s as permanent',
    async (status) => {
      const { service, post } = build();
      post.mockRejectedValue({ response: { status } });

      await expect(
        service.sendChunk('phone-id', 'secret', '5511999999999', 'olá'),
      ).resolves.toEqual({
        outcome: 'permanent_failure',
        errorCode: `HTTP_${status}`,
      });
    },
  );

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])(
    'classifies %s before dispatch as retryable',
    async (code) => {
      const { service, post } = build();
      post.mockRejectedValue({ code });

      await expect(
        service.sendChunk('phone-id', 'secret', '5511999999999', 'olá'),
      ).resolves.toEqual({
        outcome: 'retryable_failure',
        errorCode: `NETWORK_${code}`,
      });
    },
  );

  it('treats a timeout with no provider response as ambiguous', async () => {
    const { service, post } = build();
    post.mockRejectedValue({ code: 'ECONNABORTED' });

    await expect(
      service.sendChunk('phone-id', 'secret', '5511999999999', 'olá'),
    ).resolves.toEqual({
      outcome: 'ambiguous_failure',
      errorCode: 'NETWORK_ECONNABORTED',
    });
  });

  it('stops legacy multi-chunk delivery at the first failure', async () => {
    const { service } = build();
    const sendChunk = jest
      .spyOn(service, 'sendChunk')
      .mockResolvedValueOnce({ outcome: 'sent' })
      .mockResolvedValueOnce({
        outcome: 'retryable_failure',
        errorCode: 'HTTP_503',
      });

    const result = await service.sendText(
      'phone-id',
      'secret',
      '5511999999999',
      `primeiro\n\n${'x'.repeat(4100)}`,
    );

    expect(result).toBe(false);
    expect(sendChunk).toHaveBeenCalledTimes(2);
  });

  it('splits long content without exceeding the provider limit', () => {
    const chunks = chunkForWhatsApp(`a\n\n${'b'.repeat(8000)}`, 4000);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 4000)).toBe(true);
    expect(chunks.join('').replace(/\s/g, '')).toBe(`a${'b'.repeat(8000)}`);
  });
});
