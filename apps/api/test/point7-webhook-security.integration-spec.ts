/**
 * Point 7 — real PostgreSQL + Redis ingress security.
 *
 * Meta/WhatsApp is not contacted. Supertest sends the exact bytes and HMAC a
 * provider would send; the guards run before the real persistence service.
 */
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaPg } from '@prisma/adapter-pg';
import { createHmac, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';
import { PrismaClient } from '../src/generated/prisma/client';
import { AgentQueueService } from '../src/queue/agent-queue.service';
import { InboundMessageProcessingService } from '../src/queue/inbound-message-processing.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import { MetaWebhookSignatureGuard } from '../src/webhooks/meta-webhook-signature.guard';
import { WebhookRateLimitGuard } from '../src/webhooks/webhook-rate-limit.guard';
import { WebhooksController } from '../src/webhooks/webhooks.controller';
import { WebhooksService } from '../src/webhooks/webhooks.service';

const DATABASE_URL = process.env.DATABASE_URL;
const APP_SECRET = 'point7-meta-app-secret-with-enough-entropy';

function makeConfig(): ConfigService {
  const values: Record<string, string> = {
    WHATSAPP_APP_SECRET: APP_SECRET,
    WEBHOOK_MAX_BODY_BYTES: '1024',
    WEBHOOK_RATE_LIMIT_MAX: '2',
    WEBHOOK_RATE_LIMIT_WINDOW_MS: '60000',
    REDIS_HOST: process.env.REDIS_HOST ?? 'localhost',
    REDIS_PORT: process.env.REDIS_PORT ?? '6379',
  };
  return {
    get: (key: string, fallback?: string) => values[key] ?? fallback,
  } as unknown as ConfigService;
}

function signature(raw: string): string {
  return `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
}

describe('Point 7 — authenticated webhook ingress (real Postgres + Redis)', () => {
  let prisma: PrismaClient;
  let redis: RedisService;
  let app: INestApplication;
  let server: Server;
  const enqueue = jest.fn().mockResolvedValue({
    jobId: 'inbound-message-test',
    seq: 1,
    queued: true,
  });
  let tenantId: string;
  let tenantSlug: string;
  let phone: string;

  beforeAll(async () => {
    if (!DATABASE_URL) throw new Error('DATABASE_URL required');
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DATABASE_URL }),
    });
    await prisma.$connect();

    const config = makeConfig();
    redis = new RedisService(config);

    const module = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [
        WebhooksService,
        MetaWebhookSignatureGuard,
        WebhookRateLimitGuard,
        { provide: PrismaService, useValue: prisma },
        {
          provide: AgentQueueService,
          useValue: { enqueueInboundMessage: enqueue },
        },
        {
          provide: InboundMessageProcessingService,
          useValue: {
            initialProcessingData: () => ({
              processingStatus: 'PENDING_ENQUEUE',
              processingMaxAttempts: 3,
            }),
          },
        },
        { provide: RedisService, useValue: redis },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();

    app = module.createNestApplication<NestExpressApplication>({
      rawBody: true,
    });
    (app as NestExpressApplication).useBodyParser('json', { limit: 1024 });
    await app.init();
    server = app.getHttpServer() as Server;
    // Nest owns this provider's lifecycle. Waiting after app.init avoids
    // manually initialising a second ioredis client and leaking the first.
    await waitUntil(() => redis.isAvailable(), 10_000);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    enqueue.mockClear();
    const suffix = randomUUID().slice(0, 8);
    const tenant = await prisma.tenant.create({
      data: {
        name: `p7-${suffix}`,
        slug: `p7-${suffix}`,
        vertical: 'HEALTHCARE',
        metadata: {
          whatsappConfig: {
            enabled: true,
            phoneNumberId: 'test-phone-id',
            apiToken: 'test-api-token',
            verifyToken: 'test-verify-token',
          },
        },
      },
    });
    tenantId = tenant.id;
    tenantSlug = tenant.slug;
    phone = `5511${suffix}`;
  });

  afterEach(async () => {
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
  });

  function payload(externalId: string, content = 'olá') {
    return {
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ profile: { name: 'Paciente' } }],
                messages: [
                  {
                    id: externalId,
                    from: phone,
                    type: 'text',
                    text: { body: content },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
  }

  function signedPost(raw: string, suppliedSignature = signature(raw)) {
    return request(server)
      .post(`/webhooks/whatsapp/${tenantSlug}`)
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', suppliedSignature)
      .send(raw);
  }

  it('accepts a valid exact-body signature, persists, then enqueues', async () => {
    const externalId = `wamid-p7-${randomUUID()}`;
    const raw = JSON.stringify(payload(externalId));

    await signedPost(raw).expect(200, { ok: true });

    const message = await prisma.message.findUnique({
      where: { externalId },
      select: { id: true },
    });
    expect(message).not.toBeNull();
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: message!.id, tenantId }),
    );
  });

  it('rejects missing, invalid and body-modified signatures without side effects', async () => {
    const ids = [
      `wamid-missing-${randomUUID()}`,
      `wamid-invalid-${randomUUID()}`,
      `wamid-modified-${randomUUID()}`,
    ];
    const missingRaw = JSON.stringify(payload(ids[0]));
    await request(server)
      .post(`/webhooks/whatsapp/${tenantSlug}`)
      .set('content-type', 'application/json')
      .send(missingRaw)
      .expect(401);

    const invalidRaw = JSON.stringify(payload(ids[1]));
    await signedPost(invalidRaw, `sha256=${'0'.repeat(64)}`).expect(401);

    const originalRaw = JSON.stringify(payload(ids[2], 'original'));
    const modifiedRaw = JSON.stringify(payload(ids[2], 'modificado'));
    await signedPost(modifiedRaw, signature(originalRaw)).expect(401);

    expect(
      await prisma.message.count({ where: { externalId: { in: ids } } }),
    ).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('preserves the synchronous Meta verification challenge', async () => {
    await request(server)
      .get(`/webhooks/whatsapp/${tenantSlug}`)
      .query({
        'hub.mode': 'subscribe',
        'hub.challenge': 'challenge-value',
        'hub.verify_token': 'test-verify-token',
      })
      .expect(200, 'challenge-value');
  });

  it('rejects oversized JSON before persistence or enqueue', async () => {
    const externalId = `wamid-large-${randomUUID()}`;
    const raw = JSON.stringify(payload(externalId, 'x'.repeat(2048)));
    await signedPost(raw).expect(413);
    expect(await prisma.message.count({ where: { externalId } })).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('enforces the configured limit through the real Redis instance', async () => {
    const raw = JSON.stringify({
      entry: [{ changes: [{ value: { statuses: [{ id: 'status-only' }] } }] }],
    });
    await signedPost(raw).expect(200);
    await signedPost(raw).expect(200);
    await signedPost(raw).expect(429);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error('condition not satisfied before deadline');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
