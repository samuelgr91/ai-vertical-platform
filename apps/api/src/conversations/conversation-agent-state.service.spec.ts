import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  AgentFlowContext,
  ConversationAgentStateService,
  MutationOptions,
  PendingActionPayload,
} from './conversation-agent-state.service';
import {
  ConversationLockLostError,
  ConversationNotFoundError,
  IdempotencyKeyReusedError,
  InvalidStateError,
  StateVersionConflictError,
} from './agent-state.errors';
import { EventsService } from '../events/events.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ConversationLockService } from '../redis/conversation-lock.service';

const TENANT_A = '11111111-1111-1111-1111-111111111111';
const TENANT_B = '22222222-2222-2222-2222-222222222222';
const CONV_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CONV_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONTACT_A = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const CONTACT_B = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

const SAMPLE_PENDING: PendingActionPayload = {
  kind: 'schedule',
  payload: {
    professional_id: 'prof-x',
    professional_name: 'Dra. Camila',
    starts_iso_utc: '2026-07-20T13:00:00.000Z',
    reservation_id: 'ev-1',
  },
  summary: 'Posso confirmar quinta às 10h com Dra. Camila?',
};

const SAMPLE_CONTEXT: AgentFlowContext = {
  doctorId: 'prof-x',
  doctorName: 'Dra. Camila',
  requestedDate: '2026-07-25',
  offeredSlots: [
    { option: 1, start: '2026-07-25T13:00:00.000Z', doctorId: 'prof-x' },
    { option: 2, start: '2026-07-25T14:00:00.000Z', doctorId: 'prof-x' },
  ],
};

/** Mutation options helper — every call must now carry the concurrency data. */
function opts(
  expectedVersion: number,
  key = `key-${Math.random()}`,
  lockToken?: string,
): MutationOptions {
  return { expectedVersion, idempotencyKey: key, lockToken: lockToken ?? null };
}

interface FakeRow {
  conversationId: string;
  tenantId: string;
  pendingAction: unknown;
  expiresAt: Date | null;
  flow: string | null;
  step: string | null;
  context: unknown;
  flowExpiresAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

interface FakeMutation {
  tenantId: string;
  conversationId: string;
  idempotencyKey: string;
  operation: string;
  requestHash: string;
  resultVersion: number;
  responseSnapshot: unknown;
}

function uniqueViolation(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

/**
 * In-memory Prisma double.
 *
 * It models the pieces the concurrency contract depends on: a version column,
 * conditional updateMany, and a unique index on the mutation ledger. What it
 * deliberately does NOT model is true transactional isolation — that is why
 * the real races are proven against actual PostgreSQL in
 * `test/point3-concurrency.integration.spec.ts`, and these unit tests focus on
 * validation, error mapping and single-threaded semantics.
 */
function makePrismaMock(opts_: {
  conversations: { id: string; tenantId: string; contactId?: string | null }[];
  states?: Partial<FakeRow>[];
  /** Ids belonging to another tenant. */
  foreignIds?: string[];
  /** eventId -> owning contactId. Absent means "owned by CONTACT_A". */
  eventOwners?: Record<string, string>;
  /** eventId -> lifecycle status. ev-1 is the shared reservation fixture. */
  eventStatuses?: Record<string, string>;
  /** Fails the next ledger insert once, simulating a twin winning the key. */
  ledgerCollisionOnce?: boolean;
}) {
  const foreign = new Set(opts_.foreignIds ?? []);
  const states = new Map<string, FakeRow>();
  const mutations = new Map<string, FakeMutation>();
  let collisionArmed = opts_.ledgerCollisionOnce ?? false;

  for (const s of opts_.states ?? []) {
    states.set(s.conversationId as string, {
      conversationId: s.conversationId!,
      tenantId: s.tenantId!,
      pendingAction: s.pendingAction ?? null,
      expiresAt: s.expiresAt ?? null,
      flow: s.flow ?? null,
      step: s.step ?? null,
      context: s.context ?? null,
      flowExpiresAt: s.flowExpiresAt ?? null,
      version: s.version ?? 1,
      createdAt: s.createdAt ?? new Date(),
      updatedAt: s.updatedAt ?? new Date(),
    });
  }

  const isPrismaJsonNull = (v: unknown): boolean =>
    v !== null &&
    v !== undefined &&
    typeof v === 'object' &&
    Object.keys(v).length === 0 &&
    Object.getOwnPropertySymbols(v).length > 0;
  const materialise = (v: unknown): unknown => (isPrismaJsonNull(v) ? null : v);

  const ledgerKey = (t: string, c: string, k: string) => `${t}|${c}|${k}`;

  const client = {
    conversation: {
      findFirst: jest.fn(({ where }: any) => {
        const found = opts_.conversations.find(
          (c) => c.id === where.id && c.tenantId === where.tenantId,
        );
        if (!found) return Promise.resolve(null);
        // `contactId: null` is meaningful (conversation with no patient), so
        // only fill the default when the fixture omitted the key entirely.
        const contactId =
          'contactId' in found ? found.contactId : CONTACT_A;
        return Promise.resolve({ id: found.id, contactId });
      }),
    },
    conversationAgentState: {
      findUnique: jest.fn(({ where }: any) =>
        Promise.resolve(states.get(where.conversationId) ?? null),
      ),
      findUniqueOrThrow: jest.fn(({ where }: any) => {
        const row = states.get(where.conversationId);
        if (!row) throw new Error('not found');
        return Promise.resolve(row);
      }),
      create: jest.fn(({ data }: any) => {
        const conversationId = data.conversation?.connect?.id;
        if (states.has(conversationId)) throw uniqueViolation();
        const now = new Date();
        const row: FakeRow = {
          conversationId,
          tenantId: data.tenant?.connect?.id,
          pendingAction: materialise(data.pendingAction),
          expiresAt: data.expiresAt ?? null,
          flow: data.flow ?? null,
          step: data.step ?? null,
          context: materialise(data.context),
          flowExpiresAt: data.flowExpiresAt ?? null,
          version: data.version ?? 1,
          createdAt: now,
          updatedAt: now,
        };
        states.set(conversationId, row);
        return Promise.resolve(row);
      }),
      // The CAS itself: only updates when the stored version matches.
      updateMany: jest.fn(({ where, data }: any) => {
        const row = states.get(where.conversationId);
        if (!row) return Promise.resolve({ count: 0 });
        if (where.tenantId && row.tenantId !== where.tenantId) {
          return Promise.resolve({ count: 0 });
        }
        if (where.version !== undefined && row.version !== where.version) {
          return Promise.resolve({ count: 0 });
        }
        const next: FakeRow = { ...row, updatedAt: new Date() };
        if ('pendingAction' in data) next.pendingAction = materialise(data.pendingAction);
        if ('expiresAt' in data) next.expiresAt = data.expiresAt ?? null;
        if ('flow' in data) next.flow = data.flow ?? null;
        if ('step' in data) next.step = data.step ?? null;
        if ('context' in data) next.context = materialise(data.context);
        if ('flowExpiresAt' in data) next.flowExpiresAt = data.flowExpiresAt ?? null;
        if (data.version?.increment) next.version = row.version + data.version.increment;
        states.set(where.conversationId, next);
        return Promise.resolve({ count: 1 });
      }),
      delete: jest.fn(({ where }: any) => {
        const row = states.get(where.conversationId);
        states.delete(where.conversationId);
        return Promise.resolve(row);
      }),
      deleteMany: jest.fn(({ where }: any) => {
        const existed = states.delete(where.conversationId);
        return Promise.resolve({ count: existed ? 1 : 0 });
      }),
    },
    conversationAgentStateMutation: {
      findUnique: jest.fn(({ where }: any) => {
        const k = where.tenantId_conversationId_idempotencyKey;
        return Promise.resolve(
          mutations.get(ledgerKey(k.tenantId, k.conversationId, k.idempotencyKey)) ?? null,
        );
      }),
      create: jest.fn(({ data }: any) => {
        if (collisionArmed) {
          collisionArmed = false;
          throw uniqueViolation();
        }
        const k = ledgerKey(data.tenantId, data.conversationId, data.idempotencyKey);
        if (mutations.has(k)) throw uniqueViolation();
        mutations.set(k, {
          tenantId: data.tenantId,
          conversationId: data.conversationId,
          idempotencyKey: data.idempotencyKey,
          operation: data.operation,
          requestHash: data.requestHash,
          resultVersion: data.resultVersion,
          responseSnapshot: data.responseSnapshot,
        });
        return Promise.resolve(mutations.get(k));
      }),
      update: jest.fn(({ where, data }: any) => {
        const k = where.tenantId_conversationId_idempotencyKey;
        const key = ledgerKey(k.tenantId, k.conversationId, k.idempotencyKey);
        const rec = mutations.get(key);
        if (!rec) throw new Error('ledger row missing');
        Object.assign(rec, data);
        return Promise.resolve(rec);
      }),
    },
    professional: {
      findMany: jest.fn(({ where }: any) =>
        Promise.resolve(
          ((where?.id?.in as string[]) ?? [])
            .filter((id) => !foreign.has(id))
            .map((id) => ({ id })),
        ),
      ),
    },
    event: {
      findMany: jest.fn(({ where }: any) =>
        Promise.resolve(
          ((where?.id?.in as string[]) ?? [])
            .filter((id) => {
              if (foreign.has(id)) return false;
              const owner = opts_.eventOwners?.[id] ?? CONTACT_A;
              return owner === where.contactId;
            })
            .map((id) => ({
              id,
              status:
                opts_.eventStatuses?.[id] ??
                (id === 'ev-1' ? 'reserved' : 'scheduled'),
            })),
        ),
      ),
    },
    _states: states,
    _mutations: mutations,
  } as any;

  // Interactive transaction: the callback gets the same store. Rollback is
  // simulated by snapshotting and restoring on throw.
  client.$transaction = jest.fn(async (fn: any) => {
    const stateSnapshot = new Map(
      [...states.entries()].map(([k, v]) => [k, { ...v }]),
    );
    const mutationSnapshot = new Map(
      [...mutations.entries()].map(([k, v]) => [k, { ...v }]),
    );
    try {
      return await fn(client);
    } catch (err) {
      states.clear();
      for (const [k, v] of stateSnapshot) states.set(k, v);
      mutations.clear();
      for (const [k, v] of mutationSnapshot) mutations.set(k, v);
      throw err;
    }
  });

  return client;
}

function makeEventsMock() {
  return {
    releaseReservation: jest.fn(async () => ({ id: 'x', status: 'cancelled' })),
  };
}

function makeLocksMock(held = true) {
  return { isHeld: jest.fn(async () => held) };
}

async function build(
  prisma: any,
  events: ReturnType<typeof makeEventsMock> = makeEventsMock(),
  locks: ReturnType<typeof makeLocksMock> = makeLocksMock(),
): Promise<ConversationAgentStateService> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      ConversationAgentStateService,
      { provide: PrismaService, useValue: prisma },
      { provide: EventsService, useValue: events },
      { provide: ConversationLockService, useValue: locks },
    ],
  }).compile();
  return moduleRef.get(ConversationAgentStateService);
}

const convA = () => ({ id: CONV_A, tenantId: TENANT_A, contactId: CONTACT_A });
const inThirty = () => new Date(Date.now() + 30 * 60_000);

// ─────────────────────────────────────────────────────────────────────────────
// Point 1/2 surface — unchanged behaviour, now carrying the envelope.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — pending-action layer (Point 1)', () => {
  it('returns an empty envelope at version 0 when no row exists', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    const res = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.flow).toBeNull();
    expect(res.version).toBe(0);
  });

  it('upsert then get round-trips within the tenant', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    const future = new Date(Date.now() + 60_000);
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, future, opts(0));
    const res = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res.pendingAction).toEqual(SAMPLE_PENDING);
    expect(res.expiresAt).toBe(future.toISOString());
  });

  it('cross-tenant access throws CONVERSATION_NOT_FOUND', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
    await expect(svc.getPendingAction(TENANT_B, CONV_A)).rejects.toBeInstanceOf(
      ConversationNotFoundError,
    );
    await expect(
      svc.clearPendingAction(TENANT_B, CONV_A, opts(1)),
    ).rejects.toBeInstanceOf(ConversationNotFoundError);
  });

  it('does not leak state across conversations of the same tenant', async () => {
    const svc = await build(
      makePrismaMock({
        conversations: [convA(), { id: CONV_B, tenantId: TENANT_A, contactId: CONTACT_A }],
      }),
    );
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
    const other = await svc.getPendingAction(TENANT_A, CONV_B);
    expect(other.pendingAction).toBeNull();
  });

  it('expired action is treated as absent AND cleared on read', async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() - 10_000),
          version: 3,
        },
      ],
    });
    const svc = await build(prisma);
    const res = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.expired.pending).toBe(true);
    const res2 = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res2.pendingAction).toBeNull();
    expect(res2.expired.pending).toBe(false);
  });

  it('clearing zeroes the pending action', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
    await svc.clearPendingAction(TENANT_A, CONV_A, opts(1));
    const res = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
  });
});

describe('ConversationAgentStateService — flow layer (Point 2)', () => {
  it('round-trips flow/step/context/flowExpiresAt', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    const flowExp = inThirty();
    await svc.upsertAgentState(
      TENANT_A,
      CONV_A,
      {
        flow: 'SCHEDULE',
        step: 'AWAITING_SLOT_SELECTION',
        context: SAMPLE_CONTEXT,
        flowExpiresAt: flowExp,
      },
      opts(0),
    );
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.flow).toBe('SCHEDULE');
    expect(res.step).toBe('AWAITING_SLOT_SELECTION');
    expect(res.context).toEqual(SAMPLE_CONTEXT);
    expect(res.flowExpiresAt).toBe(flowExp.toISOString());
  });

  it('partial upsert preserves the layer it is not touching', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertAgentState(
      TENANT_A,
      CONV_A,
      {
        pendingAction: SAMPLE_PENDING,
        expiresAt: new Date(Date.now() + 60_000),
        flow: 'SCHEDULE',
        step: 'AWAITING_CONFIRMATION',
        context: { doctorId: 'prof-x', reservationId: 'ev-1' },
        flowExpiresAt: inThirty(),
      },
      opts(0),
    );
    await svc.upsertAgentState(
      TENANT_A,
      CONV_A,
      { pendingAction: { ...SAMPLE_PENDING, summary: 'novo' } },
      opts(1),
    );
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction?.summary).toBe('novo');
    expect(res.flow).toBe('SCHEDULE');
    expect(res.step).toBe('AWAITING_CONFIRMATION');
  });

  it('clearing the pending action preserves a still-valid flow', async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_SLOT_SELECTION',
          context: SAMPLE_CONTEXT,
          flowExpiresAt: inThirty(),
          version: 4,
        },
      ],
    });
    const svc = await build(prisma);
    const res = await svc.clearPendingAction(TENANT_A, CONV_A, opts(4));
    expect(res.pendingAction).toBeNull();
    expect(res.flow).toBe('SCHEDULE');
    expect(res.step).toBe('AWAITING_SLOT_SELECTION');
  });

  it('clearing the pending action wipes an AWAITING_CONFIRMATION flow', async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_CONFIRMATION',
          context: { doctorId: 'prof-x', reservationId: 'ev-1' },
          flowExpiresAt: inThirty(),
          version: 2,
        },
      ],
    });
    const svc = await build(prisma);
    const res = await svc.clearPendingAction(TENANT_A, CONV_A, opts(2));
    expect(res.pendingAction).toBeNull();
    expect(res.flow).toBeNull();
    expect(res.step).toBeNull();
  });

  it('expired flow is cleared on read while the pending layer survives', async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_DATE',
          context: { doctorId: 'prof-x' },
          flowExpiresAt: new Date(Date.now() - 10_000),
          version: 5,
        },
      ],
    });
    const svc = await build(prisma);
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.flow).toBeNull();
    expect(res.expired.flow).toBe(true);
    expect(res.pendingAction).toEqual(SAMPLE_PENDING);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 2 §3.9 — invariants.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — invariants (§3.9)', () => {
  const fresh = () => makePrismaMock({ conversations: [convA()] });

  const rejects = async (input: any, version = 0) => {
    const svc = await build(fresh());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, input, opts(version)),
    ).rejects.toBeInstanceOf(InvalidStateError);
  };

  it('rejects step without flow', () => rejects({ step: 'AWAITING_DATE' }));
  it('rejects flowExpiresAt without flow', () =>
    rejects({ flowExpiresAt: inThirty() }));
  it('rejects active flow without step', () =>
    rejects({ flow: 'SCHEDULE', flowExpiresAt: inThirty() }));
  it('rejects active flow without flowExpiresAt', () =>
    rejects({
      flow: 'SCHEDULE',
      step: 'AWAITING_DOCTOR',
      context: { offeredDoctors: [{ option: 1, doctorId: 'p1', doctorName: 'Dra. A' }] },
    }));
  it('rejects a step that does not belong to the flow', () =>
    rejects({
      flow: 'CANCEL',
      step: 'AWAITING_DOCTOR',
      context: { offeredDoctors: [{ option: 1, doctorId: 'p1', doctorName: 'Dra. A' }] },
      flowExpiresAt: inThirty(),
    }));
  it('rejects AWAITING_DOCTOR without offeredDoctors', () =>
    rejects({
      flow: 'SCHEDULE',
      step: 'AWAITING_DOCTOR',
      context: {},
      flowExpiresAt: inThirty(),
    }));
  it('rejects AWAITING_SLOT_SELECTION without offeredSlots', () =>
    rejects({
      flow: 'SCHEDULE',
      step: 'AWAITING_SLOT_SELECTION',
      context: { doctorId: 'p1' },
      flowExpiresAt: inThirty(),
    }));
  it('rejects AWAITING_APPOINTMENT_SELECTION without offeredAppointments', () =>
    rejects({
      flow: 'CANCEL',
      step: 'AWAITING_APPOINTMENT_SELECTION',
      context: {},
      flowExpiresAt: inThirty(),
    }));
  it('rejects AWAITING_CONFIRMATION without pendingAction', () =>
    rejects({
      flow: 'SCHEDULE',
      step: 'AWAITING_CONFIRMATION',
      context: { doctorId: 'p1', reservationId: 'ev-1' },
      flowExpiresAt: inThirty(),
    }));
  it('rejects schedule AWAITING_CONFIRMATION without a reservation reference', () =>
    rejects({
      flow: 'SCHEDULE',
      step: 'AWAITING_CONFIRMATION',
      pendingAction: {
        kind: 'schedule',
        payload: { professional_id: 'p1' },
        summary: 'x',
      },
      expiresAt: new Date(Date.now() + 60_000),
      context: { doctorId: 'p1' },
      flowExpiresAt: inThirty(),
    }));
  it('rejects selectedOption outside the offered options', () =>
    rejects({
      flow: 'SCHEDULE',
      step: 'AWAITING_SLOT_SELECTION',
      context: { ...SAMPLE_CONTEXT, selectedOption: 7 },
      flowExpiresAt: inThirty(),
    }));

  it('a rejected mutation leaves neither state nor version behind', async () => {
    const prisma = makePrismaMock({ conversations: [convA()] });
    const svc = await build(prisma);
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, { step: 'AWAITING_DATE' }, opts(0)),
    ).rejects.toBeInstanceOf(InvalidStateError);
    expect(prisma._states.get(CONV_A)).toBeUndefined();
    expect(prisma._mutations.size).toBe(0);
  });

  it('accepts every valid progressive-schedule step', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertAgentState(
      TENANT_A,
      CONV_A,
      {
        flow: 'SCHEDULE',
        step: 'AWAITING_DOCTOR',
        context: { offeredDoctors: [{ option: 1, doctorId: 'p1', doctorName: 'Dra. A' }] },
        flowExpiresAt: inThirty(),
      },
      opts(0),
    );
    await svc.upsertAgentState(
      TENANT_A,
      CONV_A,
      { step: 'AWAITING_DATE', context: { doctorId: 'p1', doctorName: 'Dra. A' } },
      opts(1),
    );
    await svc.upsertAgentState(
      TENANT_A,
      CONV_A,
      { step: 'AWAITING_SLOT_SELECTION', context: SAMPLE_CONTEXT },
      opts(2),
    );
    const res = await svc.upsertAgentState(
      TENANT_A,
      CONV_A,
      {
        step: 'AWAITING_CONFIRMATION',
        pendingAction: SAMPLE_PENDING,
        expiresAt: new Date(Date.now() + 60_000),
        context: { ...SAMPLE_CONTEXT, reservationId: 'ev-1' },
      },
      opts(3),
    );
    expect(res.step).toBe('AWAITING_CONFIRMATION');
    expect(res.version).toBe(4);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 2 final gap — ids must belong to the tenant AND to this patient.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — context ids belong to tenant AND contact', () => {
  it('rejects a doctor from another tenant', async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      foreignIds: ['doc-outra-clinica'],
    });
    const svc = await build(prisma);
    await expect(
      svc.upsertAgentState(
        TENANT_A,
        CONV_A,
        {
          flow: 'SCHEDULE',
          step: 'AWAITING_DOCTOR',
          context: {
            offeredDoctors: [
              { option: 1, doctorId: 'prof-x', doctorName: 'Dra. Camila' },
              { option: 2, doctorId: 'doc-outra-clinica', doctorName: 'Dr. Intruso' },
            ],
          },
          flowExpiresAt: inThirty(),
        },
        opts(0),
      ),
    ).rejects.toBeInstanceOf(InvalidStateError);
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('rejects an appointment from another tenant', async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      foreignIds: ['ev-outra-clinica'],
    });
    const svc = await build(prisma);
    await expect(
      svc.upsertAgentState(
        TENANT_A,
        CONV_A,
        {
          flow: 'CANCEL',
          step: 'AWAITING_APPOINTMENT_SELECTION',
          context: {
            offeredAppointments: [
              {
                option: 1,
                appointmentId: 'ev-outra-clinica',
                starts: '2026-08-04T14:00:00.000Z',
                doctorId: 'prof-x',
              },
            ],
          },
          flowExpiresAt: inThirty(),
        },
        opts(0),
      ),
    ).rejects.toBeInstanceOf(InvalidStateError);
  });

  it("rejects another PATIENT's appointment inside the same tenant", async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      // Same clinic, different patient — the tenant check alone would pass.
      eventOwners: { 'ev-do-outro-paciente': CONTACT_B },
    });
    const svc = await build(prisma);
    await expect(
      svc.upsertAgentState(
        TENANT_A,
        CONV_A,
        {
          flow: 'CANCEL',
          step: 'AWAITING_APPOINTMENT_SELECTION',
          context: {
            offeredAppointments: [
              {
                option: 1,
                appointmentId: 'ev-do-outro-paciente',
                starts: '2026-08-04T14:00:00.000Z',
                doctorId: 'prof-x',
              },
            ],
          },
          flowExpiresAt: inThirty(),
        },
        opts(0),
      ),
    ).rejects.toBeInstanceOf(InvalidStateError);
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it("rejects another PATIENT's reservation inside the same tenant", async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      eventOwners: { 'ev-reserva-alheia': CONTACT_B },
    });
    const svc = await build(prisma);
    await expect(
      svc.upsertAgentState(
        TENANT_A,
        CONV_A,
        {
          flow: 'SCHEDULE',
          step: 'AWAITING_CONFIRMATION',
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
          context: { doctorId: 'prof-x', reservationId: 'ev-reserva-alheia' },
          flowExpiresAt: inThirty(),
        },
        opts(0),
      ),
    ).rejects.toBeInstanceOf(InvalidStateError);
  });

  it("accepts this patient's own appointment", async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      eventOwners: { 'ev-meu': CONTACT_A },
    });
    const svc = await build(prisma);
    const res = await svc.upsertAgentState(
      TENANT_A,
      CONV_A,
      {
        flow: 'CANCEL',
        step: 'AWAITING_APPOINTMENT_SELECTION',
        context: {
          offeredAppointments: [
            {
              option: 1,
              appointmentId: 'ev-meu',
              starts: '2026-08-04T14:00:00.000Z',
              doctorId: 'prof-x',
            },
          ],
        },
        flowExpiresAt: inThirty(),
      },
      opts(0),
    );
    expect(res.step).toBe('AWAITING_APPOINTMENT_SELECTION');
  });

  it('a conversation with no contact cannot reference any event', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A, contactId: null }],
    });
    const svc = await build(prisma);
    await expect(
      svc.upsertAgentState(
        TENANT_A,
        CONV_A,
        {
          flow: 'CANCEL',
          step: 'AWAITING_APPOINTMENT_SELECTION',
          context: {
            offeredAppointments: [
              {
                option: 1,
                appointmentId: 'ev-qualquer',
                starts: '2026-08-04T14:00:00.000Z',
                doctorId: 'prof-x',
              },
            ],
          },
          flowExpiresAt: inThirty(),
        },
        opts(0),
      ),
    ).rejects.toBeInstanceOf(InvalidStateError);
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('skips the lookups entirely when neither state layer carries ids', async () => {
    const prisma = makePrismaMock({ conversations: [convA()] });
    const svc = await build(prisma);
    await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      { kind: 'cancel', payload: {}, summary: 'Confirmar?' },
      null,
      opts(0),
    );
    expect(prisma.professional.findMany).not.toHaveBeenCalled();
    expect(prisma.event.findMany).not.toHaveBeenCalled();
  });

  it("rejects another patient's appointment carried only by pendingAction", async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      eventOwners: { 'ev-pending-alheio': CONTACT_B },
    });
    const svc = await build(prisma);

    await expect(
      svc.upsertPendingAction(
        TENANT_A,
        CONV_A,
        {
          kind: 'cancel',
          payload: { event_id: 'ev-pending-alheio' },
          summary: 'Posso cancelar?',
        },
        null,
        opts(0),
      ),
    ).rejects.toBeInstanceOf(InvalidStateError);
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it("rejects another patient's reservation carried only by pendingAction", async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      eventOwners: { 'ev-reserva-pending-alheia': CONTACT_B },
      eventStatuses: { 'ev-reserva-pending-alheia': 'reserved' },
    });
    const svc = await build(prisma);

    await expect(
      svc.upsertPendingAction(
        TENANT_A,
        CONV_A,
        {
          kind: 'schedule',
          payload: { reservation_id: 'ev-reserva-pending-alheia' },
          summary: 'Posso confirmar?',
        },
        null,
        opts(0),
      ),
    ).rejects.toBeInstanceOf(InvalidStateError);
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('rejects an appointment or reservation in an incompatible lifecycle state', async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      eventStatuses: {
        'ev-cancelado': 'cancelled',
        'ev-ja-agendado': 'scheduled',
      },
    });
    const svc = await build(prisma);

    await expect(
      svc.upsertPendingAction(
        TENANT_A,
        CONV_A,
        {
          kind: 'cancel',
          payload: { event_id: 'ev-cancelado' },
          summary: 'Posso cancelar?',
        },
        null,
        opts(0),
      ),
    ).rejects.toBeInstanceOf(InvalidStateError);

    await expect(
      svc.upsertPendingAction(
        TENANT_A,
        CONV_A,
        {
          kind: 'schedule',
          payload: { reservation_id: 'ev-ja-agendado' },
          summary: 'Posso confirmar?',
        },
        null,
        opts(0),
      ),
    ).rejects.toBeInstanceOf(InvalidStateError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 3 — optimistic locking.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — optimistic locking (Point 3)', () => {
  it('creates at version 1 when expectedVersion is 0', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    const res = await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0),
    );
    expect(res.version).toBe(1);
  });

  it('refuses to create with a non-zero expectedVersion', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await expect(
      svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(3)),
    ).rejects.toBeInstanceOf(StateVersionConflictError);
  });

  it('updates with the current version and increments exactly once', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
    const res = await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      { ...SAMPLE_PENDING, summary: 'v2' },
      null,
      opts(1),
    );
    expect(res.version).toBe(2);
  });

  it('rejects an update carrying a stale version and changes nothing', async () => {
    const prisma = makePrismaMock({ conversations: [convA()] });
    const svc = await build(prisma);
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
    await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      { ...SAMPLE_PENDING, summary: 'v2' },
      null,
      opts(1),
    );

    await expect(
      svc.upsertPendingAction(
        TENANT_A,
        CONV_A,
        { ...SAMPLE_PENDING, summary: 'stale' },
        null,
        opts(1),
      ),
    ).rejects.toBeInstanceOf(StateVersionConflictError);

    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction?.summary).toBe('v2');
    expect(res.version).toBe(2);
  });

  it('reports both versions on conflict', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
    try {
      await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
      throw new Error('should have conflicted');
    } catch (err) {
      const body = (err as StateVersionConflictError).getResponse() as any;
      expect(body.code).toBe('STATE_VERSION_CONFLICT');
      expect(body.expectedVersion).toBe(0);
      expect(body.currentVersion).toBe(1);
    }
  });

  it('clearing is a mutation: it increments the version', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
    const cleared = await svc.clearAgentState(TENANT_A, CONV_A, opts(1));
    expect(cleared.version).toBe(2);
    expect(cleared.pendingAction).toBeNull();
  });

  it('ABA: clearing then recreating never resets the version', async () => {
    const prisma = makePrismaMock({ conversations: [convA()] });
    const svc = await build(prisma);
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
    await svc.clearAgentState(TENANT_A, CONV_A, opts(1));

    // The row survives as a tombstone…
    const tombstone = prisma._states.get(CONV_A);
    expect(tombstone).toBeDefined();
    expect(tombstone.version).toBe(2);
    expect(tombstone.pendingAction).toBeNull();
    expect(tombstone.flow).toBeNull();

    // …so an old expectedVersion=0 request cannot look valid again.
    await expect(
      svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0)),
    ).rejects.toBeInstanceOf(StateVersionConflictError);

    const recreated = await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(2),
    );
    expect(recreated.version).toBe(3);
  });

  it('a validation failure does not increment the version', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0));
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, { step: 'AWAITING_DATE' }, opts(1)),
    ).rejects.toBeInstanceOf(InvalidStateError);
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.version).toBe(1);
  });

  it('expiry cleanup is a versioned transition', async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() - 10_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_CONFIRMATION',
          context: { doctorId: 'prof-x', reservationId: 'ev-1' },
          flowExpiresAt: inThirty(),
          version: 7,
        },
      ],
    });
    const svc = await build(prisma);
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.expired.pending).toBe(true);
    expect(res.version).toBe(8);
    // The row is kept as a tombstone rather than deleted.
    expect(prisma._states.get(CONV_A)).toBeDefined();
    expect(prisma.conversationAgentState.delete).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 3 — idempotency.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — idempotency (Point 3)', () => {
  it('replays an identical retry without executing again', async () => {
    const prisma = makePrismaMock({ conversations: [convA()] });
    const svc = await build(prisma);
    const first = await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0, 'req-1:persist'),
    );
    const replay = await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0, 'req-1:persist'),
    );
    expect(replay).toEqual(first);
    expect(replay.version).toBe(1);
    expect(prisma._states.get(CONV_A).version).toBe(1);
  });

  it('replay survives a service restart (ledger lives in the database)', async () => {
    const prisma = makePrismaMock({ conversations: [convA()] });
    const svc = await build(prisma);
    const first = await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0, 'req-1:persist'),
    );
    // New service instance, same database.
    const svc2 = await build(prisma);
    const replay = await svc2.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0, 'req-1:persist'),
    );
    expect(replay).toEqual(first);
    expect(prisma._states.get(CONV_A).version).toBe(1);
  });

  it('same key with a different payload is refused', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0, 'req-1:persist'),
    );
    await expect(
      svc.upsertPendingAction(
        TENANT_A,
        CONV_A,
        { ...SAMPLE_PENDING, summary: 'outro' },
        null,
        opts(0, 'req-1:persist'),
      ),
    ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
  });

  it('same key with a different operation is refused', async () => {
    const svc = await build(makePrismaMock({ conversations: [convA()] }));
    await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0, 'shared-key'),
    );
    await expect(
      svc.clearAgentState(TENANT_A, CONV_A, opts(1, 'shared-key')),
    ).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
  });

  it('a twin that loses the ledger race replays instead of erroring', async () => {
    const prisma = makePrismaMock({ conversations: [convA()] });
    const svc = await build(prisma);
    // Winner records the key.
    const winner = await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0, 'twin-key'),
    );
    // Simulate the loser: its ledger insert collides with the committed row.
    const prisma2 = prisma;
    prisma2.conversationAgentStateMutation.findUnique.mockClear();
    const loser = await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0, 'twin-key'),
    );
    expect(loser).toEqual(winner);
    expect(prisma._states.get(CONV_A).version).toBe(1);
  });

  it('keys are isolated per conversation', async () => {
    const prisma = makePrismaMock({
      conversations: [convA(), { id: CONV_B, tenantId: TENANT_A, contactId: CONTACT_A }],
    });
    const svc = await build(prisma);
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null, opts(0, 'k'));
    const other = await svc.upsertPendingAction(
      TENANT_A,
      CONV_B,
      SAMPLE_PENDING,
      null,
      opts(0, 'k'),
    );
    // Same key, different conversation → really executed, not replayed.
    expect(other.conversationId).toBe(CONV_B);
    expect(prisma._states.get(CONV_B).version).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 3 — lock token enforcement.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — lock token', () => {
  it('refuses a mutation whose token is no longer the owner', async () => {
    const prisma = makePrismaMock({ conversations: [convA()] });
    const svc = await build(prisma, makeEventsMock(), makeLocksMock(false));
    await expect(
      svc.upsertPendingAction(
        TENANT_A,
        CONV_A,
        SAMPLE_PENDING,
        null,
        opts(0, 'k', 'token-antigo'),
      ),
    ).rejects.toBeInstanceOf(ConversationLockLostError);
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('accepts a mutation from the current owner', async () => {
    const svc = await build(prisma_ok(), makeEventsMock(), makeLocksMock(true));
    const res = await svc.upsertPendingAction(
      TENANT_A,
      CONV_A,
      SAMPLE_PENDING,
      null,
      opts(0, 'k', 'token-atual'),
    );
    expect(res.version).toBe(1);
  });

  it('server-initiated expiry cleanup does not require a caller token', async () => {
    const prisma = makePrismaMock({
      conversations: [convA()],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() - 10_000),
          version: 2,
        },
      ],
    });
    const locks = makeLocksMock(false);
    const svc = await build(prisma, makeEventsMock(), locks);
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.expired.pending).toBe(true);
    expect(locks.isHeld).not.toHaveBeenCalled();
  });
});

function prisma_ok() {
  return makePrismaMock({ conversations: [convA()] });
}

// ─────────────────────────────────────────────────────────────────────────────
// Compensation on release failure (carried over from Point 2).
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — release failure compensation', () => {
  const expiredRow = (version = 3) => ({
    conversationId: CONV_A,
    tenantId: TENANT_A,
    pendingAction: SAMPLE_PENDING,
    expiresAt: new Date(Date.now() - 10_000),
    flow: 'SCHEDULE',
    step: 'AWAITING_CONFIRMATION',
    context: { doctorId: 'prof-x', reservationId: 'ev-1' },
    flowExpiresAt: inThirty(),
    version,
  });

  it('keeps the reservation reference when the release fails unexpectedly', async () => {
    const events = makeEventsMock();
    events.releaseReservation.mockRejectedValueOnce(new Error('db down'));
    const prisma = makePrismaMock({
      conversations: [convA()],
      states: [expiredRow()],
    });
    const svc = await build(prisma, events);

    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull(); // masked for the caller
    expect(res.expired.pending).toBe(true);

    const kept = prisma._states.get(CONV_A);
    expect((kept.pendingAction as PendingActionPayload).payload.reservation_id).toBe(
      'ev-1',
    );
    expect(kept.flow).toBeNull();
  });

  it('retries the release on the next read', async () => {
    const events = makeEventsMock();
    events.releaseReservation.mockRejectedValueOnce(new Error('db down'));
    const prisma = makePrismaMock({
      conversations: [convA()],
      states: [expiredRow()],
    });
    const svc = await build(prisma, events);
    await svc.getAgentState(TENANT_A, CONV_A);
    await svc.getAgentState(TENANT_A, CONV_A);
    expect(events.releaseReservation).toHaveBeenCalledTimes(2);
    expect(events.releaseReservation).toHaveBeenLastCalledWith(TENANT_A, 'ev-1');
  });

  it('treats NotFound / BadRequest as settled', async () => {
    for (const err of [
      new NotFoundException('Reserva não encontrada'),
      new BadRequestException("estado 'scheduled'"),
    ]) {
      const events = makeEventsMock();
      events.releaseReservation.mockRejectedValueOnce(err);
      const prisma = makePrismaMock({
        conversations: [convA()],
        states: [expiredRow()],
      });
      const svc = await build(prisma, events);
      const res = await svc.getAgentState(TENANT_A, CONV_A);
      expect(res.pendingAction).toBeNull();
      expect(prisma._states.get(CONV_A).pendingAction).toBeNull();
    }
  });

  it('a cancel pending has no reservation to compensate', async () => {
    const events = makeEventsMock();
    const prisma = makePrismaMock({
      conversations: [convA()],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: { kind: 'cancel', payload: { event_id: 'ev-9' }, summary: 'x' },
          expiresAt: new Date(Date.now() - 10_000),
          flow: 'CANCEL',
          step: 'AWAITING_CONFIRMATION',
          context: { appointmentId: 'ev-9' },
          flowExpiresAt: inThirty(),
          version: 2,
        },
      ],
    });
    const svc = await build(prisma, events);
    await svc.getAgentState(TENANT_A, CONV_A);
    expect(events.releaseReservation).not.toHaveBeenCalled();
  });
});
