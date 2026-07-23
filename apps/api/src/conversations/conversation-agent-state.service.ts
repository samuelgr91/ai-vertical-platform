import { Injectable, NotFoundException } from '@nestjs/common';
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

export const AGENT_STEPS = [
  'AWAITING_DOCTOR',
  'AWAITING_DATE',
  'AWAITING_TIME',
  'AWAITING_SLOT_SELECTION',
  'AWAITING_APPOINTMENT_SELECTION',
  'AWAITING_CONFIRMATION',
] as const;
export type AgentStep = (typeof AGENT_STEPS)[number];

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
  offeredDoctors?: Array<{ option: number; doctorId: string; doctorName: string }>;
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
  constructor(private readonly prisma: PrismaService) {}

  // ── Pending-action API (Point 1 — unchanged surface) ─────────────────────

  async getPendingAction(tenantId: string, conversationId: string): Promise<AgentStateResponse> {
    return this.getAgentState(tenantId, conversationId);
  }

  async upsertPendingAction(
    tenantId: string,
    conversationId: string,
    pendingAction: PendingActionPayload,
    expiresAt: Date | null,
  ): Promise<AgentStateResponse> {
    return this.upsertAgentState(tenantId, conversationId, { pendingAction, expiresAt });
  }

  /**
   * Point 1 semantics preserved: caller expects "pending is gone". But this
   * must NOT drop an active flow — the flow layer is independent. If the row
   * ends up with no pending AND no flow, delete it entirely so the table
   * doesn't accumulate empty rows.
   */
  async clearPendingAction(tenantId: string, conversationId: string): Promise<void> {
    await this._assertConversationBelongsToTenant(tenantId, conversationId);

    const row = await this.prisma.conversationAgentState.findUnique({ where: { conversationId } });
    if (!row) return; // idempotent no-op

    const flowStillActive = row.flow !== null || row.step !== null || row.context !== null;
    if (flowStillActive) {
      await this.prisma.conversationAgentState.update({
        where: { conversationId },
        data: { pendingAction: Prisma.JsonNull, expiresAt: null },
      });
    } else {
      // Row would be completely empty — clean up.
      await this.prisma.conversationAgentState.delete({ where: { conversationId } });
    }
  }

  // ── Agent-state API (Point 2) ────────────────────────────────────────────

  /**
   * Loads the full envelope. Expired layers are cleared server-side and the
   * `expired.*` flags mirror what we just wiped so the agent can produce an
   * "expirou, quer recomeçar?" reply instead of interpreting the current
   * message under a stale context.
   */
  async getAgentState(tenantId: string, conversationId: string): Promise<AgentStateResponse> {
    await this._assertConversationBelongsToTenant(tenantId, conversationId);

    const row = await this.prisma.conversationAgentState.findUnique({ where: { conversationId } });
    if (!row) return this._emptyResponse(conversationId);

    const pendingExpired = this._isExpired(row.expiresAt);
    const flowExpired = this._isExpired(row.flowExpiresAt);

    if (pendingExpired || flowExpired) {
      const wouldBeEmpty =
        (pendingExpired || row.pendingAction === null) &&
        (flowExpired || (row.flow === null && row.step === null && row.context === null));

      if (wouldBeEmpty) {
        await this.prisma.conversationAgentState.delete({ where: { conversationId } });
      } else {
        await this.prisma.conversationAgentState.update({
          where: { conversationId },
          data: {
            ...(pendingExpired ? { pendingAction: Prisma.JsonNull, expiresAt: null } : {}),
            ...(flowExpired
              ? { flow: null, step: null, context: Prisma.JsonNull, flowExpiresAt: null }
              : {}),
          },
        });
      }

      return this._toResponse(
        {
          ...row,
          ...(pendingExpired ? { pendingAction: null, expiresAt: null } : {}),
          ...(flowExpired ? { flow: null, step: null, context: null, flowExpiresAt: null } : {}),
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
    if (input.pendingAction !== undefined) updateData.pendingAction = this._jsonForWrite(input.pendingAction);
    if (input.expiresAt !== undefined) updateData.expiresAt = input.expiresAt;
    if (input.flow !== undefined) updateData.flow = input.flow;
    if (input.step !== undefined) updateData.step = input.step;
    if (input.context !== undefined) updateData.context = this._jsonForWrite(input.context);
    if (input.flowExpiresAt !== undefined) updateData.flowExpiresAt = input.flowExpiresAt;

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
   */
  async clearAgentState(tenantId: string, conversationId: string): Promise<void> {
    await this._assertConversationBelongsToTenant(tenantId, conversationId);
    await this.prisma.conversationAgentState.deleteMany({ where: { conversationId } });
  }

  // ── internals ────────────────────────────────────────────────────────────

  private async _assertConversationBelongsToTenant(tenantId: string, conversationId: string) {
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
  private _jsonForWrite(value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
    if (value === null || value === undefined) return Prisma.JsonNull;
    return value as Prisma.InputJsonValue;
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
      pendingAction: (row.pendingAction as unknown as PendingActionPayload | null) ?? null,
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
