import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  AgentFlowContext,
  ConversationAgentStateService,
  PendingActionPayload,
} from './conversation-agent-state.service';
import { EventsService } from '../events/events.service';
import { PrismaService } from '../prisma/prisma.service';

const TENANT_A = '11111111-1111-1111-1111-111111111111';
const TENANT_B = '22222222-2222-2222-2222-222222222222';
const CONV_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CONV_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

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

// Rich fake row — mirrors the Point 2 shape. Any field absent from an upsert
// input is preserved (matches Prisma's semantics for partial updates).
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

function makePrismaMock(opts: {
  conversations: { id: string; tenantId: string }[];
  states?: Partial<FakeRow>[];
  /** Ids that belong to ANOTHER tenant — the §3.9 cross-tenant guard must
   *  reject any context carrying them. Everything else resolves as ours. */
  foreignIds?: string[];
}) {
  const foreign = new Set(opts.foreignIds ?? []);
  // Both lookups answer "which of these ids are mine?" — mirroring
  // `findMany({ where: { id: { in }, tenantId }, select: { id } })`.
  const findMineByIds = jest.fn(async ({ where }: any) =>
    ((where?.id?.in as string[]) ?? [])
      .filter((id) => !foreign.has(id))
      .map((id) => ({ id })),
  );
  const states = new Map<string, FakeRow>();
  for (const s of opts.states ?? []) {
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

  // Real Prisma passes Prisma.JsonNull as a symbol/sentinel. In-memory we
  // canonicalise it as `null`. Callers write `Prisma.JsonNull` when they
  // mean "store JSON null" — we recognise that string form in tests.
  // Prisma.JsonNull is exposed as an object carrying a Symbol key
  // (Symbol(prisma.objectEnumValue) / Symbol(nullEnum)) — we must map it to
  // real `null` in the fake row store, otherwise reads see the sentinel and
  // any subsequent `?? null` check fails to fire.
  const isPrismaJsonNull = (v: unknown): boolean => {
    if (v === null || v === undefined) return false;
    if (typeof v !== 'object') return false;
    // Prisma exposes JsonNull/DbNull as objects whose only own keys are
    // Symbols — no plain string keys. Real user payloads always have string
    // keys, so the disambiguation is unambiguous.
    return (
      Object.keys(v).length === 0 && Object.getOwnPropertySymbols(v).length > 0
    );
  };
  const materialiseJson = (v: unknown): unknown => {
    if (isPrismaJsonNull(v)) return null;
    return v;
  };

  const applyUpdate = (existing: FakeRow, data: any): FakeRow => {
    const next: FakeRow = { ...existing, updatedAt: new Date() };
    if ('pendingAction' in data)
      next.pendingAction = materialiseJson(data.pendingAction);
    if ('expiresAt' in data) next.expiresAt = data.expiresAt ?? null;
    if ('flow' in data) next.flow = data.flow ?? null;
    if ('step' in data) next.step = data.step ?? null;
    if ('context' in data) next.context = materialiseJson(data.context);
    if ('flowExpiresAt' in data)
      next.flowExpiresAt = data.flowExpiresAt ?? null;
    return next;
  };

  const applyCreate = (data: any): FakeRow => {
    const now = new Date();
    // `data` shape from service uses Prisma nested writes:
    //   { conversation: { connect: { id } }, tenant: { connect: { id } }, ... }
    const conversationId =
      data.conversation?.connect?.id ?? data.conversationId;
    const tenantId = data.tenant?.connect?.id ?? data.tenantId;
    return {
      conversationId,
      tenantId,
      pendingAction: materialiseJson(data.pendingAction ?? null),
      expiresAt: data.expiresAt ?? null,
      flow: data.flow ?? null,
      step: data.step ?? null,
      context: materialiseJson(data.context ?? null),
      flowExpiresAt: data.flowExpiresAt ?? null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
  };

  const mock = {
    conversation: {
      findFirst: jest.fn(async ({ where }: any) => {
        return (
          opts.conversations.find(
            (c) => c.id === where.id && c.tenantId === where.tenantId,
          ) ?? null
        );
      }),
    },
    conversationAgentState: {
      findUnique: jest.fn(
        async ({ where }: any) => states.get(where.conversationId) ?? null,
      ),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const existing = states.get(where.conversationId);
        const row = existing
          ? applyUpdate(existing, update)
          : applyCreate(create);
        states.set(where.conversationId, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const existing = states.get(where.conversationId);
        if (!existing) throw new Error('not found');
        const row = applyUpdate(existing, data);
        states.set(where.conversationId, row);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const existing = states.get(where.conversationId);
        if (!existing) return { count: 0 };
        states.set(where.conversationId, applyUpdate(existing, data));
        return { count: 1 };
      }),
      delete: jest.fn(async ({ where }: any) => {
        const existing = states.get(where.conversationId);
        if (!existing) throw new Error('not found');
        states.delete(where.conversationId);
        return existing;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const existed = states.delete(where.conversationId);
        return { count: existed ? 1 : 0 };
      }),
    },
    // §3.9 cross-tenant guard lookups.
    professional: { findMany: findMineByIds },
    event: { findMany: findMineByIds },
    _states: states,
  };

  // Swap real Prisma.JsonNull sentinel with our tag so mocks recognise it.
  // The service imports `Prisma` from generated client; we intercept the
  // symbol via jest.mock in each file if needed. Simpler: teach the mock
  // to also treat objects that stringify to Prisma's DbNull-like shape as
  // null. In practice Prisma.JsonNull is a Symbol — assigning it into JSON
  // land becomes a symbol, which our materialiseJson catches (typeof =
  // 'symbol', not 'object'), so add that path.
  const originalMaterialise = materialiseJson;
  (mock as any)._materialise = (v: unknown) => {
    if (typeof v === 'symbol') return null;
    return originalMaterialise(v);
  };

  return mock;
}

function makeEventsMock() {
  return {
    releaseReservation: jest.fn(async () => ({ id: 'x', status: 'cancelled' })),
  };
}

async function build(
  prisma: any,
  events: ReturnType<typeof makeEventsMock> = makeEventsMock(),
): Promise<ConversationAgentStateService> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      ConversationAgentStateService,
      { provide: PrismaService, useValue: prisma },
      { provide: EventsService, useValue: events },
    ],
  }).compile();
  return moduleRef.get(ConversationAgentStateService);
}

// Small helper: the service uses Prisma.JsonNull to zero JSON columns. Our
// mock stores whatever it receives — treat symbol/undefined/null uniformly
// as null on read. We do this by intercepting inside the update/create
// helpers already; the service tests just check for `null` in the DB row.

describe('ConversationAgentStateService — pending-action layer (Point 1)', () => {
  it('returns null pending when no row exists', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    const res = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.expiresAt).toBeNull();
    expect(res.flow).toBeNull();
  });

  it('upsert then get round-trips the pending action within tenant', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    const future = new Date(Date.now() + 60_000);
    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, future);
    const res = await svc.getPendingAction(TENANT_A, CONV_A);

    expect(res.pendingAction).toEqual(SAMPLE_PENDING);
    expect(res.expiresAt).toBe(future.toISOString());
  });

  it('cross-tenant access on the same conversation throws NotFound', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null);
    await expect(svc.getPendingAction(TENANT_B, CONV_A)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      svc.clearPendingAction(TENANT_B, CONV_A),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not leak state across conversations of the same tenant', async () => {
    const prisma = makePrismaMock({
      conversations: [
        { id: CONV_A, tenantId: TENANT_A },
        { id: CONV_B, tenantId: TENANT_A },
      ],
    });
    const svc = await build(prisma);

    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null);
    const other = await svc.getPendingAction(TENANT_A, CONV_B);
    expect(other.pendingAction).toBeNull();
  });

  it('expired action is treated as absent AND cleared on read', async () => {
    const past = new Date(Date.now() - 10_000);
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: past,
        },
      ],
    });
    const svc = await build(prisma);

    const res = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.expired.pending).toBe(true);
    const res2 = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res2.pendingAction).toBeNull();
    expect(res2.expired.pending).toBe(false); // already cleared, not "just now"
  });

  it('clear on non-existent state is idempotent no-op', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    await expect(
      svc.clearPendingAction(TENANT_A, CONV_A),
    ).resolves.toBeUndefined();
  });

  it('upsert replaces prior pending action', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    const first: PendingActionPayload = { ...SAMPLE_PENDING, summary: 'first' };
    const second: PendingActionPayload = {
      ...SAMPLE_PENDING,
      kind: 'cancel',
      payload: { event_id: 'ev-9' },
      summary: 'second',
    };

    await svc.upsertPendingAction(TENANT_A, CONV_A, first, null);
    await svc.upsertPendingAction(TENANT_A, CONV_A, second, null);

    const res = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res.pendingAction).toEqual(second);
  });

  it('clear zeros pending after upsert', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null);
    await svc.clearPendingAction(TENANT_A, CONV_A);
    const res = await svc.getPendingAction(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 2 — agent-state envelope + independence between flow and pending.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — flow layer (Point 2)', () => {
  it('getAgentState returns empty envelope when no row exists', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.flow).toBeNull();
    expect(res.step).toBeNull();
    expect(res.context).toBeNull();
    expect(res.flowExpiresAt).toBeNull();
    expect(res.pendingAction).toBeNull();
    expect(res.expired).toEqual({ flow: false, pending: false });
  });

  it('upsertAgentState round-trips flow/step/context/flowExpiresAt', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    const flowExp = new Date(Date.now() + 30 * 60_000);
    await svc.upsertAgentState(TENANT_A, CONV_A, {
      flow: 'SCHEDULE',
      step: 'AWAITING_SLOT_SELECTION',
      context: SAMPLE_CONTEXT,
      flowExpiresAt: flowExp,
    });
    const res = await svc.getAgentState(TENANT_A, CONV_A);

    expect(res.flow).toBe('SCHEDULE');
    expect(res.step).toBe('AWAITING_SLOT_SELECTION');
    expect(res.context).toEqual(SAMPLE_CONTEXT);
    expect(res.flowExpiresAt).toBe(flowExp.toISOString());
  });

  it('cross-tenant access to agent-state throws NotFound (all verbs)', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    await svc.upsertAgentState(TENANT_A, CONV_A, {
      flow: 'CANCEL',
      step: 'AWAITING_APPOINTMENT_SELECTION',
      context: {
        offeredAppointments: [
          {
            option: 1,
            appointmentId: 'ev-1',
            starts: '2026-07-27T17:00:00.000Z',
            doctorId: 'prof-x',
          },
        ],
      },
      flowExpiresAt: new Date(Date.now() + 30 * 60_000),
    });
    await expect(svc.getAgentState(TENANT_B, CONV_A)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      svc.upsertAgentState(TENANT_B, CONV_A, { flow: 'SCHEDULE' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.clearAgentState(TENANT_B, CONV_A)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('partial upsert preserves the layer it is not touching', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    // Seed both layers.
    await svc.upsertAgentState(TENANT_A, CONV_A, {
      pendingAction: SAMPLE_PENDING,
      expiresAt: new Date(Date.now() + 60_000),
      flow: 'SCHEDULE',
      step: 'AWAITING_CONFIRMATION',
      context: SAMPLE_CONTEXT,
      flowExpiresAt: new Date(Date.now() + 30 * 60_000),
    });
    // Update only the pending layer.
    await svc.upsertAgentState(TENANT_A, CONV_A, {
      pendingAction: { ...SAMPLE_PENDING, summary: 'novo' },
    });
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction?.summary).toBe('novo');
    expect(res.flow).toBe('SCHEDULE');
    expect(res.step).toBe('AWAITING_CONFIRMATION');
    expect(res.context).toEqual(SAMPLE_CONTEXT);
  });

  it('DELETE /pending-action preserves an active flow', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_SLOT_SELECTION',
          context: SAMPLE_CONTEXT,
          flowExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
    });
    const svc = await build(prisma);

    await svc.clearPendingAction(TENANT_A, CONV_A);
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.expiresAt).toBeNull();
    expect(res.flow).toBe('SCHEDULE');
    expect(res.step).toBe('AWAITING_SLOT_SELECTION');
    expect(res.context).toEqual(SAMPLE_CONTEXT);
    // Row must still exist (not deleted).
    expect(prisma.conversationAgentState.delete).not.toHaveBeenCalled();
  });

  it('DELETE /pending-action deletes the row when no flow is present', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
        },
      ],
    });
    const svc = await build(prisma);

    await svc.clearPendingAction(TENANT_A, CONV_A);
    expect(prisma.conversationAgentState.delete).toHaveBeenCalledWith({
      where: { conversationId: CONV_A },
    });
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.flow).toBeNull();
  });

  it('expired flow is cleared on read, pending-action layer is preserved', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_DOCTOR',
          context: { doctorName: 'Dr João' },
          flowExpiresAt: new Date(Date.now() - 10_000),
        },
      ],
    });
    const svc = await build(prisma);

    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.flow).toBeNull();
    expect(res.step).toBeNull();
    expect(res.context).toBeNull();
    expect(res.expired.flow).toBe(true);
    // Pending layer untouched.
    expect(res.pendingAction).toEqual(SAMPLE_PENDING);
    expect(res.expired.pending).toBe(false);
  });

  it('expired pending is cleared on read, flow layer is preserved', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() - 10_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_DOCTOR',
          context: { doctorName: 'Dr João' },
          flowExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
    });
    const svc = await build(prisma);

    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.expired.pending).toBe(true);
    expect(res.flow).toBe('SCHEDULE');
    expect(res.step).toBe('AWAITING_DOCTOR');
    expect(res.expired.flow).toBe(false);
  });

  it('both layers expired → row is deleted', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() - 10_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_DOCTOR',
          context: SAMPLE_CONTEXT,
          flowExpiresAt: new Date(Date.now() - 10_000),
        },
      ],
    });
    const svc = await build(prisma);

    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.expired.pending).toBe(true);
    expect(res.expired.flow).toBe(true);
    expect(prisma.conversationAgentState.delete).toHaveBeenCalled();
    const res2 = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res2.pendingAction).toBeNull();
    expect(res2.flow).toBeNull();
  });

  it('clearAgentState is idempotent (no throw when row absent)', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);
    await expect(
      svc.clearAgentState(TENANT_A, CONV_A),
    ).resolves.toBeUndefined();
  });

  it('upsert with flow=null clears the flow layer but preserves pending', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_DATE',
          context: { doctorId: 'x' },
          flowExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
    });
    const svc = await build(prisma);

    await svc.upsertAgentState(TENANT_A, CONV_A, {
      flow: null,
      step: null,
      context: null,
      flowExpiresAt: null,
    });
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.flow).toBeNull();
    expect(res.step).toBeNull();
    expect(res.context).toBeNull();
    expect(res.pendingAction).toEqual(SAMPLE_PENDING);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 2 §3.9 — backend invariants: impossible flow/step/context/pending
// combinations must be rejected with 400, never persisted.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — invariants (Point 2 §3.9)', () => {
  const freshPrisma = () =>
    makePrismaMock({ conversations: [{ id: CONV_A, tenantId: TENANT_A }] });
  const inThirty = () => new Date(Date.now() + 30 * 60_000);

  it('rejects step without flow', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, { step: 'AWAITING_DATE' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects flowExpiresAt without flow', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, { flowExpiresAt: inThirty() }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects active flow without step', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects active flow without flowExpiresAt', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        step: 'AWAITING_DOCTOR',
        context: {
          offeredDoctors: [
            { option: 1, doctorId: 'p1', doctorName: 'Dra. Ana' },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a step that does not belong to the flow (CANCEL/AWAITING_DOCTOR)', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'CANCEL',
        step: 'AWAITING_DOCTOR',
        context: {
          offeredDoctors: [
            { option: 1, doctorId: 'p1', doctorName: 'Dra. Ana' },
          ],
        },
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects AWAITING_DOCTOR without offeredDoctors', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        step: 'AWAITING_DOCTOR',
        context: {},
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects AWAITING_SLOT_SELECTION without offeredSlots', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        step: 'AWAITING_SLOT_SELECTION',
        context: { doctorId: 'p1' },
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects AWAITING_APPOINTMENT_SELECTION without offeredAppointments', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'CANCEL',
        step: 'AWAITING_APPOINTMENT_SELECTION',
        context: {},
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects AWAITING_CONFIRMATION without pendingAction', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        step: 'AWAITING_CONFIRMATION',
        context: { doctorId: 'p1', reservationId: 'ev-1' },
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects schedule AWAITING_CONFIRMATION without a reservation reference', async () => {
    const svc = await build(freshPrisma());
    const pendingNoReservation: PendingActionPayload = {
      kind: 'schedule',
      payload: {
        professional_id: 'p1',
        starts_iso_utc: '2026-07-27T17:00:00.000Z',
      },
      summary: 'Posso confirmar?',
    };
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        step: 'AWAITING_CONFIRMATION',
        pendingAction: pendingNoReservation,
        expiresAt: new Date(Date.now() + 60_000),
        context: { doctorId: 'p1' },
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects selectedOption outside the offered options', async () => {
    const svc = await build(freshPrisma());
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        step: 'AWAITING_SLOT_SELECTION',
        context: { ...SAMPLE_CONTEXT, selectedOption: 7 },
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a partial update whose MERGED result is invalid (clearing pending under AWAITING_CONFIRMATION)', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_CONFIRMATION',
          context: { doctorId: 'prof-x', reservationId: 'ev-1' },
          flowExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
    });
    const svc = await build(prisma);
    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, { pendingAction: null }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts every valid progressive-schedule step', async () => {
    const svc = await build(freshPrisma());
    // AWAITING_DOCTOR
    await svc.upsertAgentState(TENANT_A, CONV_A, {
      flow: 'SCHEDULE',
      step: 'AWAITING_DOCTOR',
      context: {
        offeredDoctors: [{ option: 1, doctorId: 'p1', doctorName: 'Dra. Ana' }],
      },
      flowExpiresAt: inThirty(),
    });
    // AWAITING_DATE
    await svc.upsertAgentState(TENANT_A, CONV_A, {
      step: 'AWAITING_DATE',
      context: { doctorId: 'p1', doctorName: 'Dra. Ana' },
    });
    // AWAITING_SLOT_SELECTION
    await svc.upsertAgentState(TENANT_A, CONV_A, {
      step: 'AWAITING_SLOT_SELECTION',
      context: SAMPLE_CONTEXT,
    });
    // AWAITING_CONFIRMATION
    const res = await svc.upsertAgentState(TENANT_A, CONV_A, {
      step: 'AWAITING_CONFIRMATION',
      pendingAction: SAMPLE_PENDING,
      expiresAt: new Date(Date.now() + 60_000),
      context: { ...SAMPLE_CONTEXT, reservationId: 'ev-1' },
    });
    expect(res.step).toBe('AWAITING_CONFIRMATION');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 2 §3.5 — expiry coherence: an expired confirmation cannot leave a
// zombie AWAITING_CONFIRMATION flow behind, and its reservation is released.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — expiry coherence (Point 2 §3.5)', () => {
  it('pending expiry at AWAITING_CONFIRMATION clears the flow layer too', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() - 10_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_CONFIRMATION',
          context: { doctorId: 'prof-x', reservationId: 'ev-1' },
          flowExpiresAt: new Date(Date.now() + 30 * 60_000), // flow TTL itself NOT expired
        },
      ],
    });
    const svc = await build(prisma);

    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.expired.pending).toBe(true);
    // Flow cannot survive without its confirmation.
    expect(res.flow).toBeNull();
    expect(res.step).toBeNull();
    expect(res.expired.flow).toBe(true);
  });

  it('pending expiry releases the pre-reserved slot (best-effort)', async () => {
    const events = makeEventsMock();
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() - 10_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_CONFIRMATION',
          context: { doctorId: 'prof-x', reservationId: 'ev-1' },
          flowExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
    });
    const svc = await build(prisma, events);

    await svc.getAgentState(TENANT_A, CONV_A);
    expect(events.releaseReservation).toHaveBeenCalledWith(TENANT_A, 'ev-1');
  });

  it('release failure does not break the state read (error is swallowed + logged)', async () => {
    const events = makeEventsMock();
    events.releaseReservation.mockRejectedValueOnce(new Error('boom'));
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() - 10_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_CONFIRMATION',
          context: { doctorId: 'prof-x', reservationId: 'ev-1' },
          flowExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
    });
    const svc = await build(prisma, events);

    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.flow).toBeNull();
  });

  it('pending expiry at a non-confirmation step preserves the flow (independent layers)', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() - 10_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_DATE',
          context: { doctorId: 'prof-x' },
          flowExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
    });
    const svc = await build(prisma);

    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.flow).toBe('SCHEDULE');
    expect(res.step).toBe('AWAITING_DATE');
    expect(res.expired.flow).toBe(false);
  });

  it('DELETE /pending-action wipes an AWAITING_CONFIRMATION flow instead of preserving it broken', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: SAMPLE_PENDING,
          expiresAt: new Date(Date.now() + 60_000),
          flow: 'SCHEDULE',
          step: 'AWAITING_CONFIRMATION',
          context: { doctorId: 'prof-x', reservationId: 'ev-1' },
          flowExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
    });
    const svc = await build(prisma);

    await svc.clearPendingAction(TENANT_A, CONV_A);
    const res = await svc.getAgentState(TENANT_A, CONV_A);
    expect(res.pendingAction).toBeNull();
    expect(res.flow).toBeNull();
    expect(res.step).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 2 §3.6 — compensation when releasing the pre-reservation FAILS.
//
// The reservation id lives only inside pendingAction.payload. If we wipe the
// row while the release failed, that handle is gone forever. These tests pin
// the contract: an unexpected release failure PRESERVES the reference and
// retries later; an "already gone / already settled" failure does not.
//
// The companion guarantee — that an unreleased reservation still stops
// blocking the slot on its own — is asserted in events.service.spec.ts
// ("expired reservations never permanently block a slot").
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — release failure compensation', () => {
  const expiredRow = () => ({
    conversationId: CONV_A,
    tenantId: TENANT_A,
    pendingAction: SAMPLE_PENDING, // payload.reservation_id === 'ev-1'
    expiresAt: new Date(Date.now() - 10_000),
    flow: 'SCHEDULE',
    step: 'AWAITING_CONFIRMATION',
    context: { doctorId: 'prof-x', reservationId: 'ev-1' },
    flowExpiresAt: new Date(Date.now() + 30 * 60_000),
  });

  it('keeps the reservation reference in the DB when the release fails unexpectedly', async () => {
    const events = makeEventsMock();
    events.releaseReservation.mockRejectedValueOnce(new Error('db down'));
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [expiredRow()],
    });
    const svc = await build(prisma, events);

    const res = await svc.getAgentState(TENANT_A, CONV_A);

    // Patient-facing behaviour is unchanged: the pending is reported as gone.
    expect(res.pendingAction).toBeNull();
    expect(res.expired.pending).toBe(true);
    expect(res.flow).toBeNull();

    // But the row survives and still carries the reservation id to compensate.
    const kept = prisma._states.get(CONV_A);
    expect(kept).toBeDefined();
    expect(
      (kept!.pendingAction as PendingActionPayload).payload.reservation_id,
    ).toBe('ev-1');
    // The dead flow layer is cleared even so — no zombie step survives.
    expect(kept!.flow).toBeNull();
    expect(kept!.step).toBeNull();
    expect(prisma.conversationAgentState.delete).not.toHaveBeenCalled();
  });

  it('retries the release on the next read and only then drops the row', async () => {
    const events = makeEventsMock();
    events.releaseReservation.mockRejectedValueOnce(new Error('db down'));
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [expiredRow()],
    });
    const svc = await build(prisma, events);

    await svc.getAgentState(TENANT_A, CONV_A); // 1st: fails, reference kept
    expect(prisma._states.get(CONV_A)).toBeDefined();

    const res2 = await svc.getAgentState(TENANT_A, CONV_A); // 2nd: succeeds
    expect(events.releaseReservation).toHaveBeenCalledTimes(2);
    expect(events.releaseReservation).toHaveBeenLastCalledWith(
      TENANT_A,
      'ev-1',
    );
    expect(res2.pendingAction).toBeNull();
    // Compensation done → nothing left to keep.
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('treats NotFound as settled (reservation already gone) and clears the row', async () => {
    const events = makeEventsMock();
    events.releaseReservation.mockRejectedValueOnce(
      new NotFoundException('Reserva não encontrada'),
    );
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [expiredRow()],
    });
    const svc = await build(prisma, events);

    await svc.getAgentState(TENANT_A, CONV_A);
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('treats BadRequest as settled (already confirmed/cancelled) and clears the row', async () => {
    const events = makeEventsMock();
    events.releaseReservation.mockRejectedValueOnce(
      new BadRequestException(
        "Não é possível liberar evento em estado 'scheduled'.",
      ),
    );
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [expiredRow()],
    });
    const svc = await build(prisma, events);

    await svc.getAgentState(TENANT_A, CONV_A);
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('clearAgentState retries the release for an expired pending before deleting', async () => {
    const events = makeEventsMock();
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [expiredRow()],
    });
    const svc = await build(prisma, events);

    await svc.clearAgentState(TENANT_A, CONV_A);

    expect(events.releaseReservation).toHaveBeenCalledWith(TENANT_A, 'ev-1');
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('clearAgentState does NOT delete the row when the retried release fails', async () => {
    const events = makeEventsMock();
    events.releaseReservation.mockRejectedValueOnce(new Error('db down'));
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [expiredRow()],
    });
    const svc = await build(prisma, events);

    await svc.clearAgentState(TENANT_A, CONV_A);

    const kept = prisma._states.get(CONV_A);
    expect(kept).toBeDefined();
    expect(
      (kept!.pendingAction as PendingActionPayload).payload.reservation_id,
    ).toBe('ev-1');
    expect(kept!.flow).toBeNull();
  });

  it('clearAgentState leaves a still-valid pending alone (no release, normal wipe)', async () => {
    const events = makeEventsMock();
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          ...expiredRow(),
          expiresAt: new Date(Date.now() + 60_000), // NOT expired
        },
      ],
    });
    const svc = await build(prisma, events);

    await svc.clearAgentState(TENANT_A, CONV_A);

    // confirm/decline own the release for a live pending — clearing must not
    // second-guess them.
    expect(events.releaseReservation).not.toHaveBeenCalled();
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('a cancel/reschedule pending has no reservation to compensate (row cleared)', async () => {
    const events = makeEventsMock();
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      states: [
        {
          conversationId: CONV_A,
          tenantId: TENANT_A,
          pendingAction: {
            kind: 'cancel',
            payload: { event_id: 'ev-9' },
            summary: 'x',
          },
          expiresAt: new Date(Date.now() - 10_000),
          flow: 'CANCEL',
          step: 'AWAITING_CONFIRMATION',
          context: { appointmentId: 'ev-9' },
          flowExpiresAt: new Date(Date.now() + 30 * 60_000),
        },
      ],
    });
    const svc = await build(prisma, events);

    await svc.getAgentState(TENANT_A, CONV_A);
    expect(events.releaseReservation).not.toHaveBeenCalled();
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Point 2 §3.9 — "IDs do contexto precisam pertencer ao tenant/conversa
// corretos". Structure validation is not enough: a doctorId/appointmentId from
// another clinic parked in the context would be translated into a real
// operation by the next option pick.
// ─────────────────────────────────────────────────────────────────────────────

describe('ConversationAgentStateService — context ids must belong to the tenant (§3.9)', () => {
  const inThirty = () => new Date(Date.now() + 30 * 60_000);

  it('rejects offeredDoctors holding a doctor from another tenant', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      foreignIds: ['doc-from-other-clinic'],
    });
    const svc = await build(prisma);

    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        step: 'AWAITING_DOCTOR',
        context: {
          offeredDoctors: [
            { option: 1, doctorId: 'prof-x', doctorName: 'Dra. Camila' },
            { option: 2, doctorId: 'doc-from-other-clinic', doctorName: 'Dr. Intruso' },
          ],
        },
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    // Nothing was persisted.
    expect(prisma._states.get(CONV_A)).toBeUndefined();
  });

  it('rejects a pinned doctorId from another tenant', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      foreignIds: ['doc-from-other-clinic'],
    });
    const svc = await build(prisma);

    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        step: 'AWAITING_DATE',
        context: { doctorId: 'doc-from-other-clinic', doctorName: 'Dr. Intruso' },
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects offeredAppointments holding another tenant appointment', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      foreignIds: ['ev-from-other-clinic'],
    });
    const svc = await build(prisma);

    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'CANCEL',
        step: 'AWAITING_APPOINTMENT_SELECTION',
        context: {
          offeredAppointments: [
            {
              option: 1,
              appointmentId: 'ev-from-other-clinic',
              starts: '2026-08-04T14:00:00.000Z',
              doctorId: 'prof-x',
            },
          ],
        },
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a reservationId belonging to another tenant', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
      foreignIds: ['ev-foreign-reservation'],
    });
    const svc = await build(prisma);

    await expect(
      svc.upsertAgentState(TENANT_A, CONV_A, {
        flow: 'SCHEDULE',
        step: 'AWAITING_CONFIRMATION',
        pendingAction: SAMPLE_PENDING,
        expiresAt: new Date(Date.now() + 60_000),
        context: { doctorId: 'prof-x', reservationId: 'ev-foreign-reservation' },
        flowExpiresAt: inThirty(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a context whose ids all belong to the tenant', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    const res = await svc.upsertAgentState(TENANT_A, CONV_A, {
      flow: 'SCHEDULE',
      step: 'AWAITING_SLOT_SELECTION',
      context: SAMPLE_CONTEXT,
      flowExpiresAt: inThirty(),
    });
    expect(res.step).toBe('AWAITING_SLOT_SELECTION');
    expect(prisma.professional.findMany).toHaveBeenCalled();
  });

  it('skips the lookups entirely when the context carries no ids', async () => {
    const prisma = makePrismaMock({
      conversations: [{ id: CONV_A, tenantId: TENANT_A }],
    });
    const svc = await build(prisma);

    await svc.upsertPendingAction(TENANT_A, CONV_A, SAMPLE_PENDING, null);
    expect(prisma.professional.findMany).not.toHaveBeenCalled();
    expect(prisma.event.findMany).not.toHaveBeenCalled();
  });
});
