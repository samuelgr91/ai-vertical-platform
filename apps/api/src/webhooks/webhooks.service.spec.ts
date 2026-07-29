/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { AgentQueueService } from '../queue/agent-queue.service';
import type { InboundMessageProcessingService } from '../queue/inbound-message-processing.service';
import { PrismaService } from '../prisma/prisma.service';
import { WebhookEnqueueError, WebhooksService } from './webhooks.service';

const TENANT = {
  id: 'tenant-1',
  slug: 'demo-healthcare',
  vertical: 'HEALTHCARE',
  metadata: {
    whatsappConfig: {
      enabled: true,
      phoneNumberId: 'pnid-1',
      apiToken: 'token-1',
      verifyToken: 'verify-1',
    },
  },
};
const CONTACT = {
  id: 'contact-1',
  tenantId: TENANT.id,
  name: 'Maria',
  phone: '5511999990000',
};
const CONVERSATION = {
  id: 'conv-1',
  tenantId: TENANT.id,
  contactId: CONTACT.id,
};
const EXISTING = {
  id: 'msg-existing',
  conversationId: CONVERSATION.id,
  conversation: { tenantId: TENANT.id },
};

function textPayload(externalId: string, body = 'oi') {
  return {
    entry: [
      {
        changes: [
          {
            value: {
              contacts: [{ profile: { name: 'Maria' } }],
              messages: [
                {
                  id: externalId,
                  from: CONTACT.phone,
                  type: 'text',
                  text: { body },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function audioPayload(externalId: string) {
  return {
    entry: [
      {
        changes: [
          {
            value: {
              contacts: [{ profile: { name: 'Maria' } }],
              messages: [
                {
                  id: externalId,
                  from: CONTACT.phone,
                  type: 'audio',
                  audio: { id: 'media-1' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function buildPrismaMock() {
  return {
    tenant: { findUnique: jest.fn().mockResolvedValue(TENANT) },
    contact: {
      findFirst: jest.fn().mockResolvedValue(CONTACT),
      create: jest.fn().mockResolvedValue(CONTACT),
    },
    conversation: {
      findFirst: jest.fn().mockResolvedValue(CONVERSATION),
      create: jest.fn().mockResolvedValue(CONVERSATION),
      update: jest.fn().mockResolvedValue(CONVERSATION),
    },
    message: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'msg-created' }),
    },
  };
}

function buildQueueMock() {
  return {
    enqueueInboundMessage: jest.fn().mockResolvedValue({
      jobId: 'inbound-message-msg-created',
      seq: 1,
      queued: true,
    }),
  };
}

function buildProcessingMock() {
  return {
    initialProcessingData: jest.fn().mockReturnValue({
      processingStatus: 'PENDING_ENQUEUE',
      processingMaxAttempts: 3,
    }),
  };
}

function build(
  prisma = buildPrismaMock(),
  queue = buildQueueMock(),
  processing = buildProcessingMock(),
): {
  service: WebhooksService;
  prisma: ReturnType<typeof buildPrismaMock>;
  queue: ReturnType<typeof buildQueueMock>;
  processing: ReturnType<typeof buildProcessingMock>;
} {
  return {
    service: new WebhooksService(
      prisma as unknown as PrismaService,
      queue as unknown as AgentQueueService,
      processing as unknown as InboundMessageProcessingService,
    ),
    prisma,
    queue,
    processing,
  };
}

describe('WebhooksService — Point 4 producer', () => {
  it('persists a valid inbound Message before enqueueing its stable id', async () => {
    const { service, prisma, queue } = build();

    await service.handleWhatsAppMessage(TENANT.slug, textPayload('wamid-1'));

    expect(prisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          externalId: 'wamid-1',
          senderType: 'CONTACT',
          processingStatus: 'PENDING_ENQUEUE',
          processingMaxAttempts: 3,
        }),
      }),
    );
    const persistOrder = prisma.message.create.mock.invocationCallOrder[0];
    const enqueueOrder =
      queue.enqueueInboundMessage.mock.invocationCallOrder[0];
    expect(persistOrder).toBeLessThan(enqueueOrder);
    expect(queue.enqueueInboundMessage).toHaveBeenCalledWith({
      messageId: 'msg-created',
      conversationId: CONVERSATION.id,
      tenantId: TENANT.id,
    });
  });

  it('redelivery reuses the persisted Message and retries the same logical job', async () => {
    const { service, prisma, queue } = build();
    prisma.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(EXISTING);

    await service.handleWhatsAppMessage(
      TENANT.slug,
      textPayload('wamid-retry'),
    );
    await service.handleWhatsAppMessage(
      TENANT.slug,
      textPayload('wamid-retry'),
    );

    expect(prisma.message.create).toHaveBeenCalledTimes(1);
    expect(queue.enqueueInboundMessage).toHaveBeenNthCalledWith(2, {
      messageId: EXISTING.id,
      conversationId: EXISTING.conversationId,
      tenantId: TENANT.id,
    });
  });

  it('converges a P2002 race on the winning Message and job id', async () => {
    const { service, prisma, queue } = build();
    prisma.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(EXISTING);
    prisma.message.create.mockRejectedValueOnce(
      Object.assign(new Error('unique'), { code: 'P2002' }),
    );

    await service.handleWhatsAppMessage(TENANT.slug, textPayload('wamid-race'));

    expect(queue.enqueueInboundMessage).toHaveBeenCalledWith({
      messageId: EXISTING.id,
      conversationId: EXISTING.conversationId,
      tenantId: TENANT.id,
    });
  });

  it('returns a controlled 503 for any enqueue failure', async () => {
    const queue = buildQueueMock();
    queue.enqueueInboundMessage.mockRejectedValueOnce(
      new Error('connection reset'),
    );
    const { service, prisma } = build(buildPrismaMock(), queue);

    await expect(
      service.handleWhatsAppMessage(TENANT.slug, textPayload('wamid-fail')),
    ).rejects.toBeInstanceOf(WebhookEnqueueError);
    expect(prisma.message.create).toHaveBeenCalledTimes(1);
  });

  it('retry after enqueue failure does not create another Message', async () => {
    const prisma = buildPrismaMock();
    prisma.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(EXISTING);
    const queue = buildQueueMock();
    queue.enqueueInboundMessage
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValueOnce({
        jobId: 'inbound-message-msg-existing',
        seq: 1,
        queued: true,
      });
    const { service } = build(prisma, queue);

    await expect(
      service.handleWhatsAppMessage(TENANT.slug, textPayload('wamid-recover')),
    ).rejects.toBeInstanceOf(WebhookEnqueueError);
    await expect(
      service.handleWhatsAppMessage(TENANT.slug, textPayload('wamid-recover')),
    ).resolves.toBeUndefined();

    expect(prisma.message.create).toHaveBeenCalledTimes(1);
    expect(queue.enqueueInboundMessage).toHaveBeenLastCalledWith({
      messageId: EXISTING.id,
      conversationId: EXISTING.conversationId,
      tenantId: TENANT.id,
    });
  });

  it('stores audio metadata and never downloads or transcribes in the webhook', async () => {
    const { service, prisma, queue } = build();

    await service.handleWhatsAppMessage(
      TENANT.slug,
      audioPayload('wamid-audio'),
    );

    expect(prisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          content: expect.stringContaining('transcrição pendente'),
          metadata: {
            source: 'whatsapp',
            messageType: 'audio',
            mediaId: 'media-1',
            transcriptionPending: true,
          },
        }),
      }),
    );
    expect(queue.enqueueInboundMessage).toHaveBeenCalledTimes(1);
  });

  it('does not enqueue status events or unsupported message types', async () => {
    const { service, prisma, queue } = build();

    await service.handleWhatsAppMessage(TENANT.slug, {
      entry: [{ changes: [{ value: { statuses: [{ id: 'status-1' }] } }] }],
    });
    await service.handleWhatsAppMessage(TENANT.slug, {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid-image',
                    from: CONTACT.phone,
                    type: 'image',
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    expect(prisma.message.create).not.toHaveBeenCalled();
    expect(queue.enqueueInboundMessage).not.toHaveBeenCalled();
  });

  it('does not enqueue a Message that belongs to another tenant', async () => {
    const { service, prisma, queue } = build();
    prisma.message.findUnique.mockResolvedValue({
      ...EXISTING,
      conversation: { tenantId: 'tenant-other' },
    });

    await service.handleWhatsAppMessage(
      TENANT.slug,
      textPayload('wamid-other-tenant'),
    );

    expect(queue.enqueueInboundMessage).not.toHaveBeenCalled();
  });

  it('keeps the Meta challenge synchronous', async () => {
    const { service } = build();
    await expect(
      service.verifyWhatsAppChallenge(
        TENANT.slug,
        'subscribe',
        'challenge-value',
        'verify-1',
      ),
    ).resolves.toBe('challenge-value');
  });

  it('stores but does not enqueue when WhatsApp automation is disabled', async () => {
    const prisma = buildPrismaMock();
    prisma.tenant.findUnique.mockResolvedValue({
      ...TENANT,
      metadata: {
        whatsappConfig: {
          enabled: false,
          phoneNumberId: 'pnid',
          apiToken: 'token',
        },
      },
    });
    const { service, queue } = build(prisma);

    await service.handleWhatsAppMessage(
      TENANT.slug,
      textPayload('wamid-disabled'),
    );

    expect(prisma.message.create).toHaveBeenCalledTimes(1);
    expect(queue.enqueueInboundMessage).not.toHaveBeenCalled();
  });
});
