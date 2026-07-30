/**
 * Point 3 — concurrency proven against REAL PostgreSQL and REAL Redis.
 *
 * Mocked unit tests cannot prove optimistic locking: an in-memory double
 * serialises everything by construction, so a "race" there never races. These
 * tests drive two independent service instances (separate Prisma clients =
 * separate connections) at the same version with `Promise.all`, then INSPECT
 * THE DATABASE to answer the questions that matter:
 *
 *   how many mutations actually applied?
 *   what final version was persisted?
 *   what did each competitor receive?
 *   how many idempotency records exist?
 *
 * No external service is contacted: the LLM, Google Calendar and WhatsApp are
 * never involved — the only collaborators are Postgres, Redis and a stub
 * EventsService.
 *
 * Requires DATABASE_URL + REDIS_HOST/REDIS_PORT (docker compose provides both).
 * Run: pnpm --filter api test:integration
 */
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import {
  ConversationAgentStateService,
  MutationOptions,
  PendingActionPayload,
} from '../src/conversations/conversation-agent-state.service';
import {
  IdempotencyKeyReusedError,
  StateVersionConflictError,
} from '../src/conversations/agent-state.errors';
import { ConversationLockService } from '../src/redis/conversation-lock.service';
import { RedisService } from '../src/redis/redis.service';
import type { EventsService } from '../src/events/events.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import { MetricsService } from '../src/observability/metrics.service';
import { ObservabilityContextService } from '../src/observability/observability-context.service';
import { ObservabilityEventService } from '../src/observability/observability-event.service';

const DATABASE_URL = process.env.DATABASE_URL;

// Two clients so the two "instances" genuinely contend at the database level.
function makeClient(): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: DATABASE_URL }),
  });
}

const eventsStub = {
  releaseReservation: jest.fn(async () => ({ id: 'x', status: 'cancelled' })),
} as unknown as EventsService;

function makeConfig(): ConfigService {
  return {
    get: (key: string, fallback?: string) => process.env[key] ?? fallback,
  } as unknown as ConfigService;
}

function makeLockService(redis: RedisService): ConversationLockService {
  return new ConversationLockService(redis, makeConfig());
}

function buildService(
  client: PrismaClient,
  locks: ConversationLockService,
): ConversationAgentStateService {
  return new ConversationAgentStateService(
    client as unknown as PrismaService,
    eventsStub,
    locks,
  );
}

function opts(
  expectedVersion: number,
  idempotencyKey = `k-${randomUUID()}`,
  lockToken?: string,
): MutationOptions {
  return { expectedVersion, idempotencyKey, lockToken: lockToken ?? null };
}

describe('Point 3 — real PostgreSQL + Redis concurrency', () => {
  let clientA: PrismaClient;
  let clientB: PrismaClient;
  let redis: RedisService;
  let locks: ConversationLockService;
  let svcA: ConversationAgentStateService;
  let svcB: ConversationAgentStateService;

  let tenantId: string;
  let contactId: string;
  let conversationId: string;
  let pending: PendingActionPayload;

  beforeAll(async () => {
    if (!DATABASE_URL)
      throw new Error('DATABASE_URL required for integration tests');
    clientA = makeClient();
    clientB = makeClient();
    await clientA.$connect();
    await clientB.$connect();

    redis = new RedisService(makeConfig());
    redis.onModuleInit();
    // Give ioredis a moment to reach 'ready'.
    await new Promise((r) => setTimeout(r, 300));
    locks = makeLockService(redis);

    svcA = buildService(clientA, locks);
    svcB = buildService(clientB, locks);
  });

  afterAll(async () => {
    await clientA.$disconnect();
    await clientB.$disconnect();
    await redis.onModuleDestroy();
  });

  beforeEach(async () => {
    // Fresh tenant/contact/conversation per test — no shared fixtures, so
    // tests never interfere and nothing pre-existing is mutated.
    const suffix = randomUUID().slice(0, 8);
    const tenant = await clientA.tenant.create({
      data: {
        name: `p3-${suffix}`,
        slug: `p3-${suffix}`,
        vertical: 'HEALTHCARE',
      },
    });
    tenantId = tenant.id;
    const contact = await clientA.contact.create({
      data: { tenantId, name: 'Paciente Teste' },
    });
    contactId = contact.id;
    const conv = await clientA.conversation.create({
      data: { tenantId, contactId, channel: 'WEB' },
    });
    conversationId = conv.id;
    const event = await clientA.event.create({
      data: {
        tenantId,
        contactId,
        title: 'Consulta do paciente',
        startsAt: new Date(Date.now() + 86_400_000),
        status: 'scheduled',
      },
    });
    pending = {
      kind: 'cancel',
      payload: { event_id: event.id },
      summary: 'Posso cancelar?',
    };
  });

  afterEach(async () => {
    // Cascades remove the state row, the mutation ledger and the conversation.
    await clientA.tenant.deleteMany({ where: { id: tenantId } });
  });

  // ── Optimistic locking ────────────────────────────────────────────────

  it('creates at version 1 and rejects a create with a non-zero expectation', async () => {
    const created = await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0),
    );
    expect(created.version).toBe(1);

    const row = await clientB.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row?.version).toBe(1);
  });

  it('persists a sanitized state-mutation audit event with version evidence', async () => {
    const context = new ObservabilityContextService();
    const metrics = new MetricsService();
    const audit = new ObservabilityEventService(
      clientA as unknown as PrismaService,
      context,
      metrics,
    );
    const instrumented = new ConversationAgentStateService(
      clientA as unknown as PrismaService,
      eventsStub,
      locks,
      context,
      metrics,
      audit,
    );
    const correlationId = `point9-state-${randomUUID()}`;
    const root = context.createRoot('core-api', { correlationId });

    const result = await context.run(root, () =>
      instrumented.upsertPendingAction(
        tenantId,
        conversationId,
        pending,
        null,
        opts(0, 'point9-state-mutation'),
      ),
    );
    expect(result.version).toBe(1);

    const event = await clientA.agentObservabilityEvent.findFirstOrThrow({
      where: {
        conversationId,
        eventCode: 'agent_state.mutation.completed',
      },
    });
    expect(event).toMatchObject({
      tenantId,
      conversationId,
      correlationId,
      stage: 'state_mutation',
      outcome: 'success',
      errorCode: null,
    });
    expect(event.attributes).toEqual({
      operation: 'UPSERT_PENDING_ACTION',
      expectedVersion: 0,
      resultVersion: 1,
      replayed: false,
    });
    expect(JSON.stringify(event)).not.toContain(pending.summary);
  });

  it('refuses a create when the caller claims a version it cannot have', async () => {
    await expect(
      svcA.upsertPendingAction(
        tenantId,
        conversationId,
        pending,
        null,
        opts(5),
      ),
    ).rejects.toBeInstanceOf(StateVersionConflictError);
    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row).toBeNull();
  });

  it('TWO INSTANCES racing the same version: exactly one wins, version advances once', async () => {
    await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0),
    );

    // Both read version 1 and both try to write it — launched together so they
    // genuinely contend inside Postgres.
    const [resA, resB] = await Promise.allSettled([
      svcA.upsertPendingAction(
        tenantId,
        conversationId,
        { ...pending, summary: 'instância A' },
        null,
        opts(1),
      ),
      svcB.upsertPendingAction(
        tenantId,
        conversationId,
        { ...pending, summary: 'instância B' },
        null,
        opts(1),
      ),
    ]);

    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(StateVersionConflictError);

    // The database is the arbiter: exactly one increment happened.
    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row?.version).toBe(2);

    // …and the surviving summary belongs to the winner, not a blend.
    const winner = (fulfilled[0] as PromiseFulfilledResult<any>).value;
    expect((row?.pendingAction as any).summary).toBe(
      winner.pendingAction.summary,
    );

    // The loser wrote no ledger row (its transaction rolled back).
    const ledger = await clientA.conversationAgentStateMutation.findMany({
      where: { conversationId },
    });
    expect(ledger).toHaveLength(2); // create + the winning update
  });

  it('a stale write never lands, even long after the fact', async () => {
    await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0),
    );
    await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      { ...pending, summary: 'v2' },
      null,
      opts(1),
    );

    await expect(
      svcB.upsertPendingAction(
        tenantId,
        conversationId,
        { ...pending, summary: 'atrasado' },
        null,
        opts(1),
      ),
    ).rejects.toBeInstanceOf(StateVersionConflictError);

    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect((row?.pendingAction as any).summary).toBe('v2');
    expect(row?.version).toBe(2);
  });

  it('clearing keeps a tombstone so the version never restarts (ABA)', async () => {
    await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0),
    );
    const cleared = await svcA.clearAgentState(
      tenantId,
      conversationId,
      opts(1),
    );
    expect(cleared.version).toBe(2);

    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row).not.toBeNull(); // NOT deleted
    expect(row?.pendingAction).toBeNull();
    expect(row?.flow).toBeNull();
    expect(row?.version).toBe(2);

    // An old request believing the row is absent cannot resurrect itself.
    await expect(
      svcB.upsertPendingAction(
        tenantId,
        conversationId,
        pending,
        null,
        opts(0),
      ),
    ).rejects.toBeInstanceOf(StateVersionConflictError);

    const recreated = await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(2),
    );
    expect(recreated.version).toBe(3);
  });

  it('a rejected mutation leaves no partial write and no version bump', async () => {
    await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0),
    );
    await expect(
      svcA.upsertAgentState(
        tenantId,
        conversationId,
        { step: 'AWAITING_DATE' }, // step without flow → invalid
        opts(1),
      ),
    ).rejects.toThrow();

    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row?.version).toBe(1);
    expect(row?.step).toBeNull();

    // The ledger must not keep a row for the failed attempt.
    const ledger = await clientA.conversationAgentStateMutation.findMany({
      where: { conversationId },
    });
    expect(ledger).toHaveLength(1);
  });

  it('two instances racing the expiry cleanup apply it once', async () => {
    // Seed an already-expired pending action directly.
    await clientA.conversationAgentState.create({
      data: {
        conversationId,
        tenantId,
        pendingAction: pending as never,
        expiresAt: new Date(Date.now() - 60_000),
        version: 1,
      },
    });

    const [a, b] = await Promise.all([
      svcA.getAgentState(tenantId, conversationId),
      svcB.getAgentState(tenantId, conversationId),
    ]);

    // Both callers see the cleaned state, neither sees a stale pending action.
    expect(a.pendingAction).toBeNull();
    expect(b.pendingAction).toBeNull();

    // Exactly one transition was applied.
    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row?.version).toBe(2);
    expect(row).not.toBeNull(); // tombstone kept
  });

  // ── Idempotency ───────────────────────────────────────────────────────

  it('an identical retry replays without touching the version', async () => {
    const key = 'req-42:persist-state';
    const first = await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0, key),
    );
    const replay = await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0, key),
    );

    expect(replay).toEqual(first);
    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row?.version).toBe(1);
    const ledger = await clientA.conversationAgentStateMutation.findMany({
      where: { conversationId },
    });
    expect(ledger).toHaveLength(1);
  });

  it('a retry replays after a service restart, because the ledger is in Postgres', async () => {
    const key = 'req-77:persist-state';
    const first = await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0, key),
    );

    // "Restart": brand-new client and service, nothing carried in memory.
    const fresh = makeClient();
    await fresh.$connect();
    try {
      const svcFresh = buildService(fresh, locks);
      const replay = await svcFresh.upsertPendingAction(
        tenantId,
        conversationId,
        pending,
        null,
        opts(0, key),
      );
      expect(replay.version).toBe(first.version);
      const row = await fresh.conversationAgentState.findUnique({
        where: { conversationId },
      });
      expect(row?.version).toBe(1);
    } finally {
      await fresh.$disconnect();
    }
  });

  it('TWO IDENTICAL CONCURRENT requests execute once and both get the same answer', async () => {
    const key = 'req-99:persist-state';
    const [a, b] = await Promise.all([
      svcA.upsertPendingAction(
        tenantId,
        conversationId,
        pending,
        null,
        opts(0, key),
      ),
      svcB.upsertPendingAction(
        tenantId,
        conversationId,
        pending,
        null,
        opts(0, key),
      ),
    ]);

    // Same result for both callers…
    expect(a.version).toBe(b.version);
    expect(a.version).toBe(1);

    // …one mutation applied, one ledger row created.
    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row?.version).toBe(1);
    const ledger = await clientA.conversationAgentStateMutation.findMany({
      where: { conversationId },
    });
    expect(ledger).toHaveLength(1);
  });

  it('the same key with a different payload is refused and changes nothing', async () => {
    const key = 'req-13:persist-state';
    await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0, key),
    );
    await expect(
      svcA.upsertPendingAction(
        tenantId,
        conversationId,
        { ...pending, summary: 'outro payload' },
        null,
        opts(0, key),
      ),
    ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);

    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect((row?.pendingAction as any).summary).toBe(pending.summary);
    expect(row?.version).toBe(1);
  });

  it('keys are isolated between conversations and between tenants', async () => {
    const key = 'chave-compartilhada';
    await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0, key),
    );

    // Another conversation, same tenant, same key → really executes.
    const conv2 = await clientA.conversation.create({
      data: { tenantId, contactId, channel: 'WEB' },
    });
    const other = await svcA.upsertPendingAction(
      tenantId,
      conv2.id,
      pending,
      null,
      opts(0, key),
    );
    expect(other.conversationId).toBe(conv2.id);
    expect(other.version).toBe(1);

    // Another tenant entirely.
    const suffix = randomUUID().slice(0, 8);
    const tenant2 = await clientA.tenant.create({
      data: {
        name: `p3b-${suffix}`,
        slug: `p3b-${suffix}`,
        vertical: 'HEALTHCARE',
      },
    });
    try {
      const contact2 = await clientA.contact.create({
        data: { tenantId: tenant2.id, name: 'Outro' },
      });
      const conv3 = await clientA.conversation.create({
        data: { tenantId: tenant2.id, contactId: contact2.id, channel: 'WEB' },
      });
      const event2 = await clientA.event.create({
        data: {
          tenantId: tenant2.id,
          contactId: contact2.id,
          title: 'Consulta do outro tenant',
          startsAt: new Date(Date.now() + 86_400_000),
          status: 'scheduled',
        },
      });
      const third = await svcA.upsertPendingAction(
        tenant2.id,
        conv3.id,
        {
          ...pending,
          payload: { event_id: event2.id },
        },
        null,
        opts(0, key),
      );
      expect(third.version).toBe(1);
    } finally {
      await clientA.tenant.deleteMany({ where: { id: tenant2.id } });
    }
  });

  // ── Redis lock, for real ──────────────────────────────────────────────

  it('a real lock excludes a competitor and different conversations run in parallel', async () => {
    const held = await locks.acquire(tenantId, conversationId);
    expect(held).not.toBeNull();
    try {
      const competitor = await locks.acquire(tenantId, conversationId, {
        waitMs: 200,
      });
      expect(competitor).toBeNull();

      const otherConversation = await locks.acquire(tenantId, randomUUID());
      expect(otherConversation).not.toBeNull();
      await locks.release(otherConversation!);
    } finally {
      await locks.release(held!);
    }
  });

  it('a foreign token can neither release nor renew a real lock', async () => {
    const held = await locks.acquire(tenantId, conversationId);
    try {
      const impostor = { ...held!, token: randomUUID() };
      expect(await locks.release(impostor)).toBe(false);
      expect(await locks.renew(impostor)).toBe(false);
      // Still owned by the original holder.
      expect(await locks.isHeld(tenantId, conversationId, held!.token)).toBe(
        true,
      );
    } finally {
      await locks.release(held!);
    }
  });

  it('a real lock expires on its own so a dead holder cannot wedge the conversation', async () => {
    const shortLived = await locks.acquire(tenantId, conversationId, {
      ttlMs: 300,
    });
    expect(shortLived).not.toBeNull();
    await new Promise((r) => setTimeout(r, 450));
    const next = await locks.acquire(tenantId, conversationId, { waitMs: 200 });
    expect(next).not.toBeNull();
    await locks.release(next!);
  });

  it('a mutation carrying an expired token is refused before or after takeover', async () => {
    const old = await locks.acquire(tenantId, conversationId, { ttlMs: 300 });
    await new Promise((r) => setTimeout(r, 450)); // let it lapse

    // No new owner yet: an absent Redis key means the old lease expired, not
    // that the stale worker may continue.
    await expect(
      svcA.upsertPendingAction(
        tenantId,
        conversationId,
        pending,
        null,
        opts(0, `k-${randomUUID()}`, old!.token),
      ),
    ).rejects.toMatchObject({ status: 423 });

    // Nothing was written.
    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row).toBeNull();

    const fresh = await locks.acquire(tenantId, conversationId, {
      waitMs: 500,
    });
    expect(fresh).not.toBeNull();
    try {
      // The current owner still writes normally.
      const ok = await svcA.upsertPendingAction(
        tenantId,
        conversationId,
        pending,
        null,
        opts(0, `k-${randomUUID()}`, fresh!.token),
      );
      expect(ok.version).toBe(1);
    } finally {
      await locks.release(fresh!);
    }
  });

  it('even without any lock, Postgres still prevents a lost update', async () => {
    // Deliberately no lock tokens: this is the guarantee that survives a total
    // Redis outage.
    await svcA.upsertPendingAction(
      tenantId,
      conversationId,
      pending,
      null,
      opts(0),
    );

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        (i % 2 === 0 ? svcA : svcB).upsertPendingAction(
          tenantId,
          conversationId,
          { ...pending, summary: `concorrente ${i}` },
          null,
          opts(1),
        ),
      ),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(1);

    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row?.version).toBe(2); // exactly one increment, not five
  });

  // ── Point 2 isolation, verified against real rows ─────────────────────

  it("rejects another patient's appointment stored in the context", async () => {
    const professional = await clientA.professional.create({
      data: { tenantId, name: 'Dr. Teste' },
    });
    const otherContact = await clientA.contact.create({
      data: { tenantId, name: 'Outro Paciente' },
    });
    const foreignEvent = await clientA.event.create({
      data: {
        tenantId,
        contactId: otherContact.id,
        professionalId: professional.id,
        title: 'Consulta de outro paciente',
        startsAt: new Date(Date.now() + 86_400_000),
        status: 'scheduled',
      },
    });

    await expect(
      svcA.upsertAgentState(
        tenantId,
        conversationId,
        {
          flow: 'CANCEL',
          step: 'AWAITING_APPOINTMENT_SELECTION',
          context: {
            offeredAppointments: [
              {
                option: 1,
                appointmentId: foreignEvent.id,
                starts: foreignEvent.startsAt.toISOString(),
                doctorId: professional.id,
              },
            ],
          },
          flowExpiresAt: new Date(Date.now() + 1_800_000),
        },
        opts(0),
      ),
    ).rejects.toMatchObject({ status: 400 });

    // Nothing persisted, and the other patient's appointment is untouched.
    const row = await clientA.conversationAgentState.findUnique({
      where: { conversationId },
    });
    expect(row).toBeNull();
    const stillThere = await clientA.event.findUnique({
      where: { id: foreignEvent.id },
    });
    expect(stillThere?.status).toBe('scheduled');
  });

  it("accepts this patient's own appointment", async () => {
    const professional = await clientA.professional.create({
      data: { tenantId, name: 'Dr. Teste' },
    });
    const mine = await clientA.event.create({
      data: {
        tenantId,
        contactId,
        professionalId: professional.id,
        title: 'Minha consulta',
        startsAt: new Date(Date.now() + 86_400_000),
        status: 'scheduled',
      },
    });

    const res = await svcA.upsertAgentState(
      tenantId,
      conversationId,
      {
        flow: 'CANCEL',
        step: 'AWAITING_APPOINTMENT_SELECTION',
        context: {
          offeredAppointments: [
            {
              option: 1,
              appointmentId: mine.id,
              starts: mine.startsAt.toISOString(),
              doctorId: professional.id,
            },
          ],
        },
        flowExpiresAt: new Date(Date.now() + 1_800_000),
      },
      opts(0),
    );
    expect(res.step).toBe('AWAITING_APPOINTMENT_SELECTION');
    expect(res.version).toBe(1);
  });
});
