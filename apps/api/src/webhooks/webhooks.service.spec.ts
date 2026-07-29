/**
 * WebhooksService specs — Meta WhatsApp idempotency contract.
 *
 * Meta delivers webhooks at-least-once: the same message id can arrive twice
 * (or more) due to retries. The service MUST guarantee that:
 *
 *   1. A second delivery with the same `messages[0].id` is short-circuited
 *      BEFORE the agent runs — no second Message row, no second agent call,
 *      no second WhatsApp send.
 *
 *   2. If the dedup pre-check passes but a parallel handler wins the
 *      Message.externalId unique-index race (Prisma P2002 on create), the
 *      second handler treats it as a no-op — it MUST NOT throw, MUST NOT
 *      invoke the agent or send another reply.
 *
 *   3. Distinct externalIds are processed independently — both yield an
 *      agent run and a WhatsApp reply.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { AgentQueueService } from '../queue/agent-queue.service';
import { WebhooksService } from './webhooks.service';
import { PrismaService } from '../prisma/prisma.service';

const TENANT = {
  id: 'tenant-1',
  slug: 'demo-healthcare',
  vertical: 'HEALTHCARE',
  metadata: {
    whatsappConfig: {
      enabled: true,
      phoneNumberId: 'pnid-1',
      apiToken: 'token-1',
      verifyToken: 'vt',
    },
  },
};

const CONTACT = { id: 'contact-1', tenantId: TENANT.id, name: 'Maria', phone: '5511999990000' };
const CONVERSATION = { id: 'conv-1', tenantId: TENANT.id, contactId: CONTACT.id };

function metaPayload(externalId: string, body = 'oi') {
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
                  from: '5511999990000',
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

interface MockPrisma {
  tenant: { findUnique: jest.Mock };
  contact: { findFirst: jest.Mock; create: jest.Mock };
  conversation: { findFirst: jest.Mock; create: jest.Mock; update: jest.Mock };
  message: { findUnique: jest.Mock; create: jest.Mock; findMany: jest.Mock };
}

function buildPrismaMock(): MockPrisma {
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
      findUnique: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'msg-x' }),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
}

interface MockHttp {
  axiosRef: { post: jest.Mock };
}

function buildHttpMock(): MockHttp {
  return {
    axiosRef: {
      // Two endpoints are hit: AI agent (returns {reply}) and WhatsApp send.
      // Default both to success — individual tests can override.
      post: jest.fn().mockResolvedValue({ data: { reply: 'Olá!' } }),
    },
  };
}

/**
 * Point 4: the webhook no longer runs the agent at all — it enqueues a job and
 * returns. "The agent was triggered" is therefore measured by the enqueue,
 * which is what these dedup tests have always really been about: one delivery
 * must produce exactly one execution.
 */
function buildQueueMock() {
  return {
    enqueueInboundMessage: jest
      .fn()
      .mockResolvedValue({ jobId: 'inbound-message-msg-1', seq: 1 }),
  };
}

async function build(
  prisma: MockPrisma,
  http: MockHttp,
  queue: ReturnType<typeof buildQueueMock> = buildQueueMock(),
): Promise<WebhooksService> {
  const mod: TestingModule = await Test.createTestingModule({
    providers: [
      WebhooksService,
      { provide: PrismaService, useValue: prisma },
      { provide: HttpService, useValue: http },
      { provide: AgentQueueService, useValue: queue },
      {
        provide: ConfigService,
        useValue: { get: jest.fn().mockImplementation((key: string, fallback?: unknown) => fallback) },
      },
    ],
  }).compile();
  return mod.get(WebhooksService);
}

function isAgentCall(url: string): boolean {
  return url.includes('/recepcionista/run') || url.includes('/tutor/run');
}

function isWhatsAppSend(url: string): boolean {
  return url.includes('graph.facebook.com') && url.includes('/messages');
}

/**
 * Agent executions triggered. Point 4: an enqueued job IS the execution, and
 * the webhook must no longer call the agent over HTTP at all — so a non-zero
 * HTTP count here would itself be a regression.
 */
function countAgentCalls(post: jest.Mock, queue?: ReturnType<typeof buildQueueMock>): number {
  const http = post.mock.calls.filter((c) => typeof c[0] === 'string' && isAgentCall(c[0])).length;
  return http + (queue ? queue.enqueueInboundMessage.mock.calls.length : 0);
}

function countWhatsAppSends(post: jest.Mock): number {
  return post.mock.calls.filter((c) => typeof c[0] === 'string' && isWhatsAppSend(c[0])).length;
}

describe('WebhooksService — Meta WhatsApp idempotency', () => {
  it('pre-check dedup: second delivery with same externalId is short-circuited before agent runs', async () => {
    const prisma = buildPrismaMock();
    const http = buildHttpMock();

    // First call: no existing Message → process normally.
    // Second call: Message already found → short-circuit.
    prisma.message.findUnique
      .mockResolvedValueOnce(null) // 1st delivery: not seen
      .mockResolvedValueOnce({ id: 'msg-existing' }); // 2nd delivery: already processed

    const queue = buildQueueMock();
    const svc = await build(prisma, http, queue);

    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-1'));
    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-1'));

    // Only ONE patient Message row created (from the 1st call).
    const patientCreates = prisma.message.create.mock.calls.filter(
      (c) => c[0]?.data?.senderType === 'CONTACT',
    );
    expect(patientCreates).toHaveLength(1);

    // Exactly ONE execution is triggered — not two.
    expect(countAgentCalls(http.axiosRef.post, queue)).toBe(1);
    // Point 4: the reply is sent by the WORKER, so the HTTP request must send
    // nothing. A non-zero count here would mean the slow path came back.
    expect(countWhatsAppSends(http.axiosRef.post)).toBe(0);
  });

  it('race dedup: P2002 on Message.create is swallowed — no agent call, no send, no throw', async () => {
    const prisma = buildPrismaMock();
    const http = buildHttpMock();

    // Pre-check passes (parallel handler hasn't committed yet), then unique
    // index fires on insert. Service must catch P2002 and return cleanly.
    prisma.message.findUnique.mockResolvedValue(null);
    prisma.message.create.mockImplementationOnce(() => {
      const err = new Error('Unique constraint failed') as Error & { code: string };
      err.code = 'P2002';
      return Promise.reject(err);
    });

    const queue = buildQueueMock();
    const svc = await build(prisma, http, queue);

    await expect(
      svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-race')),
    ).resolves.toBeUndefined();

    expect(countAgentCalls(http.axiosRef.post, queue)).toBe(0);
    expect(countWhatsAppSends(http.axiosRef.post)).toBe(0);
  });

  it('distinct externalIds are processed independently', async () => {
    const prisma = buildPrismaMock();
    const http = buildHttpMock();
    prisma.message.findUnique.mockResolvedValue(null);

    const queue = buildQueueMock();
    const svc = await build(prisma, http, queue);
    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-A', 'oi'));
    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-B', 'qual o horário?'));

    const patientCreates = prisma.message.create.mock.calls.filter(
      (c) => c[0]?.data?.senderType === 'CONTACT',
    );
    expect(patientCreates).toHaveLength(2);
    expect(countAgentCalls(http.axiosRef.post, queue)).toBe(2);
    // Still nothing sent from the request path — that is the worker's job.
    expect(countWhatsAppSends(http.axiosRef.post)).toBe(0);
  });

  it('does NOT call agent when whatsappConfig.enabled is false', async () => {
    const prisma = buildPrismaMock();
    const http = buildHttpMock();
    prisma.message.findUnique.mockResolvedValue(null);
    prisma.tenant.findUnique.mockResolvedValue({
      ...TENANT,
      metadata: {
        whatsappConfig: { enabled: false, phoneNumberId: 'pnid', apiToken: 't', verifyToken: 'v' },
      },
    });

    const queue = buildQueueMock();
    const svc = await build(prisma, http, queue);
    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-disabled'));

    // Message is still persisted, but the bot is not invoked and no reply is sent.
    expect(prisma.message.create).toHaveBeenCalled();
    expect(countAgentCalls(http.axiosRef.post, queue)).toBe(0);
    expect(countWhatsAppSends(http.axiosRef.post)).toBe(0);
  });
});
