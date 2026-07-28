import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventsService } from '../events/events.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

// ── Pending-action layer (Point 1) ─────────────────────────────────────────
export interface PendingActionPayload {
  kind: 'schedule' | 'cancel' | 'reschedule';
  payload: Record<string, unknown>;
  summary: string;
}

// ── Flow layer (Point 2) ───────────────────────────────────────────────────
// Values allowed for flow/step. Validated at the DTO/service boundary — the
// DB stores plain VARCHAR so adding a new flow does not require a migration.
export const AGENT_FLOWS = ['SCHEDULE', 'CANCEL', 'RESCHEDULE'] as const;
export type AgentFlow = (typeof AGENT_FLOWS)[number];

// AWAITING_TIME deliberately does not exist: once a date is known the agent
// offers concrete slots (AWAITING_SLOT_SELECTION) instead of asking for a
// free-form time, so no node ever produced it. Keeping an accepted-but-never-
// written step only widens what the backend must consider valid.
export const AGENT_STEPS = [
  'AWAITING_DOCTOR',
  'AWAITING_DATE',
  'AWAITING_SLOT_SELECTION',
  'AWAITING_APPOINTMENT_SELECTION',
  'AWAITING_CONFIRMATION',
] as const;
export type AgentStep = (typeof AGENT_STEPS)[number];

// Which steps make sense inside each flow. A CANCEL flow never waits for a
// doctor pick; a SCHEDULE flow never waits for an appointment pick.
const VALID_STEPS_PER_FLOW: Record<AgentFlow, readonly AgentStep[]> = {
  SCHEDULE: [
    'AWAITING_DOCTOR',
    'AWAITING_DATE',
    'AWAITING_SLOT_SELECTION',
    'AWAITING_CONFIRMATION',
  ],
  CANCEL: ['AWAITING_APPOINTMENT_SELECTION', 'AWAITING_CONFIRMATION'],
  RESCHEDULE: [
    'AWAITING_APPOINTMENT_SELECTION',
    'AWAITING_DATE',
    'AWAITING_SLOT_SELECTION',
    'AWAITING_CONFIRMATION',
  ],
};

// Structured slice the agent is allowed to carry across turns. Keeping the
// shape explicit prevents nodes from smuggling clinical data into a JSON
// grab-bag — the LLM extracts entities, code puts them here.
export interface AgentFlowContext {
  doctorId?: string;
  doctorName?: string;
  specialtyId?: string;
  requestedDate?: string; // YYYY-MM-DD
  requestedTime?: string; // HH:MM (24h BRT)
  requestedPeriod?: 'manhã' | 'tarde' | 'noite' | 'qualquer';
  appointmentId?: string;
  offeredDoctors?: Array<{
    option: number;
    doctorId: string;
    doctorName: string;
  }>;
  offeredAppointments?: Array<{
    option: number;
    appointmentId: string;
    starts: string; // ISO UTC
    doctorId: string;
    doctorName?: string;
  }>;
  offeredSlots?: Array<{
    option: number;
    start: string; // ISO UTC
    end?: string; // ISO UTC
    doctorId: string;
  }>;
  selectedOption?: number;
  reservationId?: string;
  reservedUntil?: string; // ISO UTC
}

// ── Response envelope ──────────────────────────────────────────────────────
export interface AgentStateExpiredFlags {
  flow: boolean;
  pending: boolean;
}

export interface AgentStateResponse {
  conversationId: string;
  // pending-action layer
  pendingAction: PendingActionPayload | null;
  expiresAt: string | null;
  // flow layer
  flow: AgentFlow | null;
  step: AgentStep | null;
  context: AgentFlowContext | null;
  flowExpiresAt: string | null;
  // meta
  version: number;
  updatedAt: string;
  // signals which layers we just auto-cleared on read (agent can render a
  // "seu processo anterior expirou" reply instead of interpreting the
  // message in the wrong context).
  expired: AgentStateExpiredFlags;
}

export interface UpsertAgentStateInput {
  pendingAction?: PendingActionPayload | null;
  expiresAt?: Date | null;
  flow?: AgentFlow | null;
  step?: AgentStep | null;
  context?: AgentFlowContext | null;
  flowExpiresAt?: Date | null;
}

@Injectable()
export class ConversationAgentStateService {
  private readonly logger = new Logger(ConversationAgentStateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventsService: EventsService,
  ) {}

  // ── Pending-action API (Point 1 — unchanged surface) ─────────────────────

  async getPendingAction(
    tenantId: string,
    conversationId: string,
  ): Promise<AgentStateResponse> {
    return this.getAgentState(tenantId, conversationId);
  }

  async upsertPendingAction(
    tenantId: string,
    conversationId: string,
    pendingAction: PendingActionPayload,
    expiresAt: Date | null,
  ): Promise<AgentStateResponse> {
    return this.upsertAgentState(tenantId, conversationId, {
      pendingAction,
      expiresAt,
    });
  }

  /**
   * Point 1 semantics preserved: caller expects "pending is gone". But this
   * must NOT drop an active flow — the flow layer is independent. If the row
   * ends up with no pending AND no flow, delete it entirely so the table
   * doesn't accumulate empty rows.
   */
  async clearPendingAction(
    tenantId: string,
    conversationId: string,
  ): Promise<void> {
    await this._assertConversationBelongsToTenant(tenantId, conversationId);

    const row = await this.prisma.conversationAgentState.findUnique({
      where: { conversationId },
    });
    if (!row) return; // idempotent no-op

    // A flow parked at AWAITING_CONFIRMATION exists only to interpret the
    // "sim/não" for the pending action being removed here. Without that
    // pending, the step is semantically broken — clear the flow layer too
    // instead of leaving flow=X/step=AWAITING_CONFIRMATION/pending=null.
    const flowStillValid =
      (row.flow !== null || row.step !== null || row.context !== null) &&
      row.step !== 'AWAITING_CONFIRMATION';

    if (flowStillValid) {
      await this.prisma.conversationAgentState.update({
        where: { conversationId },
        data: { pendingAction: Prisma.JsonNull, expiresAt: null },
      });
    } else {
      // Row would be empty or semantically invalid — clean up entirely.
      await this.prisma.conversationAgentState.delete({
        where: { conversationId },
      });
    }
  }

  // ── Agent-state API (Point 2) ────────────────────────────────────────────

  /**
   * Loads the full envelope. Expired layers are cleared server-side and the
   * `expired.*` flags mirror what we just wiped so the agent can produce an
   * "expirou, quer recomeçar?" reply instead of interpreting the current
   * message under a stale context.
   */
  async getAgentState(
    tenantId: string,
    conversationId: string,
  ): Promise<AgentStateResponse> {
    await this._assertConversationBelongsToTenant(tenantId, conversationId);

    const row = await this.prisma.conversationAgentState.findUnique({
      where: { conversationId },
    });
    if (!row) return this._emptyResponse(conversationId);

    const pendingExpired = this._isExpired(row.expiresAt);
    // Coherence rule (Point 2): a flow parked at AWAITING_CONFIRMATION cannot
    // survive its pending action — the step's whole meaning is "waiting for
    // the sim/não of that action". When the pending expires, the flow layer
    // expires with it, otherwise the next read would resume a flow that has
    // nothing to confirm.
    const flowExpired =
      this._isExpired(row.flowExpiresAt) ||
      (pendingExpired && row.step === 'AWAITING_CONFIRMATION');

    if (pendingExpired || flowExpired) {
      // Free the pre-reserved slot tied to the expired confirmation. The
      // reservation's own TTL (aligned with expiresAt) already guarantees the
      // slot stops blocking availability; the explicit release just makes it
      // prompt AND removes the dead row.
      //
      // If the release fails for an unexpected reason we must NOT erase the
      // pending action: `payload.reservation_id` is the only handle left to
      // compensate with. We keep it in the DB (a "compensation pending" row),
      // mask it as expired in the response so the patient-facing behaviour is
      // unchanged, and retry the release on every subsequent read until it
      // succeeds. See _releaseReservationIfAny for the outcome semantics.
      const releaseOutcome = pendingExpired
        ? await this._releaseReservationIfAny(tenantId, row.pendingAction)
        : 'not-needed';
      const keepPendingForCompensation = releaseOutcome === 'failed';

      const clearPendingInDb = pendingExpired && !keepPendingForCompensation;
      const wouldBeEmpty =
        (clearPendingInDb || row.pendingAction === null) &&
        (flowExpired ||
          (row.flow === null && row.step === null && row.context === null));

      if (wouldBeEmpty) {
        await this.prisma.conversationAgentState.delete({
          where: { conversationId },
        });
      } else {
        await this.prisma.conversationAgentState.update({
          where: { conversationId },
          data: {
            ...(clearPendingInDb
              ? { pendingAction: Prisma.JsonNull, expiresAt: null }
              : {}),
            ...(flowExpired
              ? {
                  flow: null,
                  step: null,
                  context: Prisma.JsonNull,
                  flowExpiresAt: null,
                }
              : {}),
          },
        });
      }

      // The response always masks an expired pending as absent — the agent
      // must never act on it, whether or not the compensation succeeded.
      return this._toResponse(
        {
          ...row,
          ...(pendingExpired ? { pendingAction: null, expiresAt: null } : {}),
          ...(flowExpired
            ? { flow: null, step: null, context: null, flowExpiresAt: null }
            : {}),
        },
        { flow: flowExpired, pending: pendingExpired },
      );
    }

    return this._toResponse(row, { flow: false, pending: false });
  }

  /**
   * Partial upsert. Only fields present in `input` are written; omitted fields
   * are left as-is (this is how the agent updates one layer without touching
   * the other). To explicitly clear a layer, pass `null`.
   */
  async upsertAgentState(
    tenantId: string,
    conversationId: string,
    input: UpsertAgentStateInput,
  ): Promise<AgentStateResponse> {
    await this._assertConversationBelongsToTenant(tenantId, conversationId);

    // Validate the state the row will END UP in (existing row + this partial
    // update), not just the incoming fields — an individually harmless PATCH
    // can still produce an impossible combination.
    const existing = await this.prisma.conversationAgentState.findUnique({
      where: { conversationId },
    });
    this._assertValidMergedState(existing, input);
    // Structure alone is not enough (§3.9): every entity id we are about to
    // persist must belong to THIS tenant. Without it a caller could park
    // another clinic's doctor/appointment id in the context and have the next
    // turn resolve an option to it.
    if (input.context !== undefined && input.context !== null) {
      await this._assertContextIdsBelongToTenant(tenantId, input.context);
    }

    const createData: Prisma.ConversationAgentStateCreateInput = {
      conversation: { connect: { id: conversationId } },
      tenant: { connect: { id: tenantId } },
      pendingAction: this._jsonForWrite(input.pendingAction),
      expiresAt: input.expiresAt ?? null,
      flow: input.flow ?? null,
      step: input.step ?? null,
      context: this._jsonForWrite(input.context),
      flowExpiresAt: input.flowExpiresAt ?? null,
    };

    const updateData: Prisma.ConversationAgentStateUpdateInput = {};
    if (input.pendingAction !== undefined)
      updateData.pendingAction = this._jsonForWrite(input.pendingAction);
    if (input.expiresAt !== undefined) updateData.expiresAt = input.expiresAt;
    if (input.flow !== undefined) updateData.flow = input.flow;
    if (input.step !== undefined) updateData.step = input.step;
    if (input.context !== undefined)
      updateData.context = this._jsonForWrite(input.context);
    if (input.flowExpiresAt !== undefined)
      updateData.flowExpiresAt = input.flowExpiresAt;

    const row = await this.prisma.conversationAgentState.upsert({
      where: { conversationId },
      create: createData,
      update: updateData,
    });
    return this._toResponse(row, { flow: false, pending: false });
  }

  /**
   * Full wipe — used when the agent decides "start over": handoff completed,
   * patient abandoned the interaction, or an operation succeeded and both
   * layers should be reset. Idempotent.
   *
   * One exception: a row holding an EXPIRED schedule confirmation still owns
   * the only reference to its pre-reservation. Deleting it blindly would strand
   * that reservation with no handle to compensate, so we first retry the
   * release; only when that settles (released or nothing-to-free) do we delete.
   * Non-expired pendings are untouched here — confirm/decline own their own
   * release path, and clearing them is the agent's explicit decision.
   */
  async clearAgentState(
    tenantId: string,
    conversationId: string,
  ): Promise<void> {
    await this._assertConversationBelongsToTenant(tenantId, conversationId);

    const row = await this.prisma.conversationAgentState.findUnique({
      where: { conversationId },
    });
    if (!row) return; // idempotent no-op

    if (this._isExpired(row.expiresAt) && row.pendingAction !== null) {
      const outcome = await this._releaseReservationIfAny(
        tenantId,
        row.pendingAction,
      );
      if (outcome === 'failed') {
        // Keep the reference; drop only the flow layer so no stale step
        // survives. The next read retries the release.
        await this.prisma.conversationAgentState.update({
          where: { conversationId },
          data: {
            flow: null,
            step: null,
            context: Prisma.JsonNull,
            flowExpiresAt: null,
          },
        });
        return;
      }
    }

    await this.prisma.conversationAgentState.deleteMany({
      where: { conversationId },
    });
  }

  // ── internals ────────────────────────────────────────────────────────────

  /**
   * Domain invariants for the flow layer (Point 2 §3.9). Applied to the
   * MERGED result of `existing row + partial input`. Violations are the
   * caller's bug — reject with 400 instead of persisting an impossible state.
   */
  private _assertValidMergedState(
    existing: {
      pendingAction: Prisma.JsonValue | null;
      expiresAt: Date | null;
      flow: string | null;
      step: string | null;
      context: Prisma.JsonValue | null;
      flowExpiresAt: Date | null;
    } | null,
    input: UpsertAgentStateInput,
  ): void {
    const merged = {
      pendingAction:
        input.pendingAction !== undefined
          ? input.pendingAction
          : ((existing?.pendingAction as unknown as PendingActionPayload | null) ??
            null),
      flow:
        input.flow !== undefined
          ? input.flow
          : ((existing?.flow as AgentFlow | null) ?? null),
      step:
        input.step !== undefined
          ? input.step
          : ((existing?.step as AgentStep | null) ?? null),
      context:
        input.context !== undefined
          ? input.context
          : ((existing?.context as unknown as AgentFlowContext | null) ?? null),
      flowExpiresAt:
        input.flowExpiresAt !== undefined
          ? input.flowExpiresAt
          : (existing?.flowExpiresAt ?? null),
    };

    const fail = (reason: string): never => {
      throw new BadRequestException(`Estado de fluxo inválido: ${reason}`);
    };

    if (merged.flow === null) {
      if (merged.step !== null) fail('step exige um flow ativo');
      if (merged.flowExpiresAt !== null)
        fail('flowExpiresAt exige um flow ativo');
      if (merged.context !== null) fail('context exige um flow ativo');
      return;
    }

    if (!AGENT_FLOWS.includes(merged.flow))
      fail(`flow desconhecido '${merged.flow}'`);
    if (merged.step === null) fail('flow ativo exige um step');
    const validSteps = VALID_STEPS_PER_FLOW[merged.flow];
    if (!validSteps.includes(merged.step!)) {
      fail(`step '${merged.step}' não pertence ao flow '${merged.flow}'`);
    }
    if (merged.flowExpiresAt === null) fail('flow ativo exige flowExpiresAt');

    const ctx = merged.context ?? {};
    switch (merged.step) {
      case 'AWAITING_DOCTOR':
        if (
          !Array.isArray(ctx.offeredDoctors) ||
          ctx.offeredDoctors.length === 0
        ) {
          fail('AWAITING_DOCTOR exige offeredDoctors não-vazio');
        }
        break;
      case 'AWAITING_DATE':
        if (merged.flow === 'SCHEDULE' && !ctx.doctorId) {
          fail(`${merged.step} em SCHEDULE exige doctorId no contexto`);
        }
        if (merged.flow === 'RESCHEDULE' && !ctx.appointmentId) {
          fail(`${merged.step} em RESCHEDULE exige appointmentId no contexto`);
        }
        break;
      case 'AWAITING_SLOT_SELECTION':
        if (!Array.isArray(ctx.offeredSlots) || ctx.offeredSlots.length === 0) {
          fail('AWAITING_SLOT_SELECTION exige offeredSlots não-vazio');
        }
        break;
      case 'AWAITING_APPOINTMENT_SELECTION':
        if (
          !Array.isArray(ctx.offeredAppointments) ||
          ctx.offeredAppointments.length === 0
        ) {
          fail(
            'AWAITING_APPOINTMENT_SELECTION exige offeredAppointments não-vazio',
          );
        }
        break;
      case 'AWAITING_CONFIRMATION': {
        if (!merged.pendingAction) {
          fail('AWAITING_CONFIRMATION exige uma pendingAction');
        }
        const pending = merged.pendingAction as PendingActionPayload;
        if (pending.kind === 'schedule') {
          const reservationRef =
            ctx.reservationId ??
            (pending.payload?.reservation_id as string | undefined);
          if (!reservationRef) {
            fail(
              'AWAITING_CONFIRMATION de schedule exige a referência da reserva',
            );
          }
        }
        break;
      }
    }

    // A selected option, when recorded, must point at something we offered.
    if (ctx.selectedOption !== undefined) {
      const pools: Array<{ option: number }> = [
        ...(ctx.offeredDoctors ?? []),
        ...(ctx.offeredSlots ?? []),
        ...(ctx.offeredAppointments ?? []),
      ];
      if (
        pools.length > 0 &&
        !pools.some((o) => o.option === ctx.selectedOption)
      ) {
        fail(
          `selectedOption ${ctx.selectedOption} não existe nas opções oferecidas`,
        );
      }
    }
  }

  /**
   * §3.9 — cross-tenant guard for the ids carried in the flow context.
   *
   * The conversation is already tenant-checked, but the context is where the
   * agent stores the entities a later turn will resolve options against. A
   * doctorId or appointmentId from another clinic must never be persisted:
   * the next "opção 2" would translate it into a real operation.
   *
   * Two batched lookups (professionals, events), only for ids actually
   * present, so the common path stays cheap.
   */
  private async _assertContextIdsBelongToTenant(
    tenantId: string,
    context: AgentFlowContext,
  ): Promise<void> {
    const professionalIds = new Set<string>();
    const eventIds = new Set<string>();

    if (context.doctorId) professionalIds.add(context.doctorId);
    for (const o of context.offeredDoctors ?? []) {
      if (o?.doctorId) professionalIds.add(o.doctorId);
    }
    for (const o of context.offeredSlots ?? []) {
      if (o?.doctorId) professionalIds.add(o.doctorId);
    }
    for (const o of context.offeredAppointments ?? []) {
      if (o?.doctorId) professionalIds.add(o.doctorId);
      if (o?.appointmentId) eventIds.add(o.appointmentId);
    }
    if (context.appointmentId) eventIds.add(context.appointmentId);
    // The pre-reservation is an Event row too — it must be ours as well.
    if (context.reservationId) eventIds.add(context.reservationId);

    if (professionalIds.size > 0) {
      const found = await this.prisma.professional.findMany({
        where: { id: { in: [...professionalIds] }, tenantId },
        select: { id: true },
      });
      const ours = new Set(found.map((p) => p.id));
      const foreign = [...professionalIds].filter((id) => !ours.has(id));
      if (foreign.length > 0) {
        throw new BadRequestException(
          `Estado de fluxo inválido: profissional(is) fora do tenant: ${foreign.join(', ')}`,
        );
      }
    }

    if (eventIds.size > 0) {
      const found = await this.prisma.event.findMany({
        where: { id: { in: [...eventIds] }, tenantId },
        select: { id: true },
      });
      const ours = new Set(found.map((e) => e.id));
      const foreign = [...eventIds].filter((id) => !ours.has(id));
      if (foreign.length > 0) {
        throw new BadRequestException(
          `Estado de fluxo inválido: consulta(s)/reserva(s) fora do tenant: ${foreign.join(', ')}`,
        );
      }
    }
  }

  /**
   * Best-effort release of the pre-reservation referenced by an (expired)
   * schedule pending action.
   *
   * Outcomes:
   *   'not-needed' — nothing to free: not a schedule pending, no reservation
   *                  reference, or the reservation is already gone/cancelled/
   *                  confirmed (NotFound / BadRequest from EventsService).
   *   'released'   — the slot was actively returned to the pool.
   *   'failed'     — an UNEXPECTED error (infra/DB). The caller must NOT drop
   *                  the reservation reference: it is the only handle left for
   *                  compensation, and we retry on the next read.
   */
  private async _releaseReservationIfAny(
    tenantId: string,
    pendingAction: Prisma.JsonValue | null,
  ): Promise<'released' | 'not-needed' | 'failed'> {
    const pending = pendingAction as unknown as PendingActionPayload | null;
    if (!pending || pending.kind !== 'schedule') return 'not-needed';
    const reservationId = pending.payload?.reservation_id as string | undefined;
    if (!reservationId) return 'not-needed';
    try {
      await this.eventsService.releaseReservation(tenantId, reservationId);
      return 'released';
    } catch (err) {
      // NotFound = row already gone; BadRequest = not in 'reserved' state
      // (already cancelled or already confirmed). Both mean "nothing left to
      // free" — the compensation is complete by definition.
      if (
        err instanceof NotFoundException ||
        err instanceof BadRequestException
      ) {
        return 'not-needed';
      }
      // Infra failure. Log AND signal, so the caller keeps the reference.
      this.logger.error(
        `Falha inesperada ao liberar reserva ${reservationId} de pending expirado; ` +
          `mantendo a referência para nova tentativa: ${String(err)}`,
      );
      return 'failed';
    }
  }

  private async _assertConversationBelongsToTenant(
    tenantId: string,
    conversationId: string,
  ) {
    const conv = await this.prisma.conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { id: true },
    });
    if (!conv) throw new NotFoundException('Conversa não encontrada');
  }

  private _isExpired(expiresAt: Date | null): boolean {
    return expiresAt !== null && expiresAt.getTime() <= Date.now();
  }

  /**
   * Prisma distinguishes "don't touch" (omit) from "write JSON null"
   * (Prisma.JsonNull). We map: undefined→omit (handled by caller), null→JsonNull,
   * object→object.
   */
  private _jsonForWrite(
    value: unknown,
  ): Prisma.InputJsonValue | typeof Prisma.JsonNull {
    if (value === null || value === undefined) return Prisma.JsonNull;
    return value;
  }

  private _emptyResponse(conversationId: string): AgentStateResponse {
    return {
      conversationId,
      pendingAction: null,
      expiresAt: null,
      flow: null,
      step: null,
      context: null,
      flowExpiresAt: null,
      version: 1,
      updatedAt: new Date().toISOString(),
      expired: { flow: false, pending: false },
    };
  }

  private _toResponse(
    row: {
      conversationId: string;
      pendingAction: Prisma.JsonValue | null;
      expiresAt: Date | null;
      flow: string | null;
      step: string | null;
      context: Prisma.JsonValue | null;
      flowExpiresAt: Date | null;
      version: number;
      updatedAt: Date;
    },
    expired: AgentStateExpiredFlags,
  ): AgentStateResponse {
    return {
      conversationId: row.conversationId,
      pendingAction:
        (row.pendingAction as unknown as PendingActionPayload | null) ?? null,
      expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
      flow: (row.flow as AgentFlow | null) ?? null,
      step: (row.step as AgentStep | null) ?? null,
      context: (row.context as unknown as AgentFlowContext | null) ?? null,
      flowExpiresAt: row.flowExpiresAt ? row.flowExpiresAt.toISOString() : null,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
      expired,
    };
  }
}
