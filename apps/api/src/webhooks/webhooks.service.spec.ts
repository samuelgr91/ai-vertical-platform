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
import { ConversationAgentRunnerService } from '../conversations/conversation-agent-runner.service';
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
 * Point 3: the healthcare agent is no longer called over HTTP from here — it
 * goes through ConversationAgentRunnerService, which owns the conversation
 * lock. The runner mock therefore stands in for "the agent ran", and
 * countAgentCalls() sums it with the tutor's still-direct HTTP call so the
 * assertions keep testing the same thing they always did.
 */
function buildRunnerMock() {
  return {
    run: jest.fn().mockResolvedValue({
      status: 'ok',
      reply: { reply: 'Olá!', needsHandoff: false, handoffReason: null },
    }),
  };
}

async function build(
  prisma: MockPrisma,
  http: MockHttp,
  runner: ReturnType<typeof buildRunnerMock> = buildRunnerMock(),
): Promise<WebhooksService> {
  const mod: TestingModule = await Test.createTestingModule({
    providers: [
      WebhooksService,
      { provide: PrismaService, useValue: prisma },
      { provide: HttpService, useValue: http },
      { provide: ConversationAgentRunnerService, useValue: runner },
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

/** Agent invocations: the runner (healthcare) plus any direct HTTP (tutor). */
function countAgentCalls(post: jest.Mock, runner?: ReturnType<typeof buildRunnerMock>): number {
  const http = post.mock.calls.filter((c) => typeof c[0] === 'string' && isAgentCall(c[0])).length;
  return http + (runner ? runner.run.mock.calls.length : 0);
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

    const runner = buildRunnerMock();
    const svc = await build(prisma, http, runner);

    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-1'));
    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-1'));

    // Only ONE patient Message row created (from the 1st call).
    const patientCreates = prisma.message.create.mock.calls.filter(
      (c) => c[0]?.data?.senderType === 'CONTACT',
    );
    expect(patientCreates).toHaveLength(1);

    // Agent and WhatsApp send each fire only ONCE — not twice.
    expect(countAgentCalls(http.axiosRef.post, runner)).toBe(1);
    expect(countWhatsAppSends(http.axiosRef.post)).toBe(1);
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

    const runner = buildRunnerMock();
    const svc = await build(prisma, http, runner);

    await expect(
      svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-race')),
    ).resolves.toBeUndefined();

    expect(countAgentCalls(http.axiosRef.post, runner)).toBe(0);
    expect(countWhatsAppSends(http.axiosRef.post)).toBe(0);
  });

  it('distinct externalIds are processed independently', async () => {
    const prisma = buildPrismaMock();
    const http = buildHttpMock();
    prisma.message.findUnique.mockResolvedValue(null);

    const runner = buildRunnerMock();
    const svc = await build(prisma, http, runner);
    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-A', 'oi'));
    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-B', 'qual o horário?'));

    const patientCreates = prisma.message.create.mock.calls.filter(
      (c) => c[0]?.data?.senderType === 'CONTACT',
    );
    expect(patientCreates).toHaveLength(2);
    expect(countAgentCalls(http.axiosRef.post, runner)).toBe(2);
    expect(countWhatsAppSends(http.axiosRef.post)).toBe(2);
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

    const runner = buildRunnerMock();
    const svc = await build(prisma, http, runner);
    await svc.handleWhatsAppMessage('demo-healthcare', metaPayload('wamid-disabled'));

    // Message is still persisted, but the bot is not invoked and no reply is sent.
    expect(prisma.message.create).toHaveBeenCalled();
    expect(countAgentCalls(http.axiosRef.post, runner)).toBe(0);
    expect(countWhatsAppSends(http.axiosRef.post)).toBe(0);
  });
});
