import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { EventsService } from '../events/events.service';
import { EventRescheduleService } from '../events/event-reschedule.service';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ConversationLockService } from '../redis/conversation-lock.service';
import { MetricsService } from '../observability/metrics.service';
import { ObservabilityContextService } from '../observability/observability-context.service';
import { ObservabilityEventService } from '../observability/observability-event.service';
import { StructuredLoggerService } from '../observability/structured-logger.service';
import {
  ConversationLockLostError,
  ConversationNotFoundError,
  IdempotencyKeyReusedError,
  InvalidStateError,
  StateVersionConflictError,
} from './agent-state.errors';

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
  rescheduleId?: string;
  appointmentVersion?: number;
  reservationId?: string;
  reservationVersion?: number;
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
  // meta — `version` is the optimistic-concurrency token the caller must send
  // back as expectedVersion on its next mutation.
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

/** Point 3 — every mutation must declare what it expects and who it is. */
export interface MutationOptions {
  /** Version the caller observed. 0 means "I believe no row exists yet". */
  expectedVersion: number;
  /** Stable per logical mutation; replays return the stored result. */
  idempotencyKey: string;
  /** Conversation lock token, when the caller holds one. */
  lockToken?: string | null;
}

export const AGENT_STATE_OPERATIONS = [
  'UPSERT_AGENT_STATE',
  'UPSERT_PENDING_ACTION',
  'CLEAR_PENDING_ACTION',
  'CLEAR_AGENT_STATE',
  'EXPIRE_LAYERS',
] as const;
export type AgentStateOperation = (typeof AGENT_STATE_OPERATIONS)[number];

/** Shape of the row we compare-and-set against. */
interface StateRow {
  conversationId: string;
  tenantId: string;
  pendingAction: Prisma.JsonValue | null;
  expiresAt: Date | null;
  flow: string | null;
  step: string | null;
  context: Prisma.JsonValue | null;
  flowExpiresAt: Date | null;
  version: number;
  updatedAt: Date;
}

@Injectable()
export class ConversationAgentStateService {
  private readonly logger = new Logger(ConversationAgentStateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventsService: EventsService,
    private readonly locks: ConversationLockService,
    @Optional() private readonly observability?: ObservabilityContextService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly operationalEvents?: ObservabilityEventService,
    @Optional() private readonly structured?: StructuredLoggerService,
    @Optional() private readonly reschedules?: EventRescheduleService,
  ) {}

  // ── Reads ────────────────────────────────────────────────────────────────

  async getPendingAction(
    tenantId: string,
    conversationId: string,
  ): Promise<AgentStateResponse> {
    return this.getAgentState(tenantId, conversationId);
  }

  /**
   * Loads the envelope, clearing expired layers as a versioned transition.
   *
   * Point 3 — the cleanup is a real mutation: it compare-and-sets on the
   * version we just observed and bumps it, so two instances reading at the
   * same moment cannot both "clean" the row. The loser simply re-reads the
   * winner's result rather than writing over it, and the caller always gets
   * the current state, never a stale snapshot presented as fresh.
   */
  async getAgentState(
    tenantId: string,
    conversationId: string,
  ): Promise<AgentStateResponse> {
    await this._assertConversationBelongsToTenant(tenantId, conversationId);

    const row = await this.prisma.conversationAgentState.findUnique({
      where: { conversationId },
    });
    if (!row) return this._emptyResponse(conversationId, 0);

    const pendingExpired = this._isExpired(row.expiresAt);
    // Coherence rule (Point 2): a flow parked at AWAITING_CONFIRMATION cannot
    // survive its pending action — the step's whole meaning is "waiting for
    // the sim/não of that action".
    const flowExpired =
      this._isExpired(row.flowExpiresAt) ||
      (pendingExpired && row.step === 'AWAITING_CONFIRMATION');

    if (!pendingExpired && !flowExpired) {
      return this._toResponse(row, { flow: false, pending: false });
    }

    // Free the pre-reserved slot tied to the expired confirmation. On an
    // unexpected failure we keep the pending action, because
    // payload.reservation_id is the only handle left to compensate with.
    const releaseOutcome = pendingExpired
      ? await this._releaseReservationIfAny(tenantId, row.pendingAction)
      : 'not-needed';
    const keepPendingForCompensation = releaseOutcome === 'failed';
    const clearPendingInDb = pendingExpired && !keepPendingForCompensation;

    // Keyed by the observed version so two racing instances derive the SAME
    // key: one applies the transition, the other replays it.
    const idempotencyKey = `internal:expire:${conversationId}:${row.version}`;

    try {
      const result = await this._mutate({
        tenantId,
        conversationId,
        operation: 'EXPIRE_LAYERS',
        options: { expectedVersion: row.version, idempotencyKey },
        // Expiry cleanup is server-initiated; there is no caller lock to check.
        skipLockCheck: true,
        buildNextState: (current) => ({
          ...current,
          ...(clearPendingInDb ? { pendingAction: null, expiresAt: null } : {}),
          ...(flowExpired
            ? { flow: null, step: null, context: null, flowExpiresAt: null }
            : {}),
        }),
        // The invariant check is skipped here: we are REMOVING state, and the
        // compensation path may deliberately retain a pending action whose
        // flow is gone — a shape the forward-direction rules would reject.
        skipInvariants: true,
        responseOverrides: { flow: flowExpired, pending: pendingExpired },
        // When we kept the pending action only to retry its release, the
        // caller must still see it as gone: it is expired, and acting on it
        // would be wrong. The row keeps the reference; the envelope does not.
        maskPendingInResponse: keepPendingForCompensation,
      });
      return result;
    } catch (err) {
      if (err instanceof StateVersionConflictError) {
        // Someone else expired it first. Re-read and return the winner's
        // state — never our stale snapshot.
        const fresh = await this.prisma.conversationAgentState.findUnique({
          where: { conversationId },
        });
        if (!fresh) return this._emptyResponse(conversationId, row.version);
        return this._toResponse(fresh, {
          flow: flowExpired,
          pending: pendingExpired,
        });
      }
      throw err;
    }
  }

  // ── Mutations ────────────────────────────────────────────────────────────

  async upsertPendingAction(
    tenantId: string,
    conversationId: string,
    pendingAction: PendingActionPayload,
    expiresAt: Date | null,
    options: MutationOptions,
  ): Promise<AgentStateResponse> {
    return this._mutate({
      tenantId,
      conversationId,
      operation: 'UPSERT_PENDING_ACTION',
      options,
      payloadForHash: {
        pendingAction,
        expiresAt: expiresAt?.toISOString() ?? null,
      },
      buildNextState: (current) => ({
        ...current,
        pendingAction: pendingAction as unknown as Prisma.JsonValue,
        expiresAt,
      }),
    });
  }

  /**
   * Clears the pending action. A flow parked at AWAITING_CONFIRMATION exists
   * only to interpret the sim/não of that action, so it is cleared with it —
   * otherwise the row would keep a step with nothing to confirm.
   */
  async clearPendingAction(
    tenantId: string,
    conversationId: string,
    options: MutationOptions,
  ): Promise<AgentStateResponse> {
    return this._mutate({
      tenantId,
      conversationId,
      operation: 'CLEAR_PENDING_ACTION',
      options,
      skipInvariants: true,
      buildNextState: (current) => {
        const flowStillValid =
          (current.flow !== null ||
            current.step !== null ||
            current.context !== null) &&
          current.step !== 'AWAITING_CONFIRMATION';
        return {
          ...current,
          pendingAction: null,
          expiresAt: null,
          ...(flowStillValid
            ? {}
            : { flow: null, step: null, context: null, flowExpiresAt: null }),
        };
      },
    });
  }

  /**
   * Full wipe of both layers. The ROW SURVIVES as a tombstone so `version`
   * keeps climbing — deleting it and letting a later create restart at 1
   * would make a stale expectedVersion look valid again (ABA).
   */
  async clearAgentState(
    tenantId: string,
    conversationId: string,
    options: MutationOptions,
  ): Promise<AgentStateResponse> {
    return this._mutate({
      tenantId,
      conversationId,
      operation: 'CLEAR_AGENT_STATE',
      options,
      skipInvariants: true,
      buildNextState: () => ({
        pendingAction: null,
        expiresAt: null,
        flow: null,
        step: null,
        context: null,
        flowExpiresAt: null,
      }),
      // Clearing an already-absent state must still produce a row, so the
      // version has somewhere to live.
      onMissingRelease: true,
    });
  }

  /**
   * Partial upsert. Only fields present in `input` are written; omitted
   * fields keep their stored value. Pass `null` to clear one explicitly.
   */
  async upsertAgentState(
    tenantId: string,
    conversationId: string,
    input: UpsertAgentStateInput,
    options: MutationOptions,
  ): Promise<AgentStateResponse> {
    return this._mutate({
      tenantId,
      conversationId,
      operation: 'UPSERT_AGENT_STATE',
      options,
      payloadForHash: {
        pendingAction: input.pendingAction,
        expiresAt: input.expiresAt?.toISOString() ?? input.expiresAt,
        flow: input.flow,
        step: input.step,
        context: input.context,
        flowExpiresAt:
          input.flowExpiresAt?.toISOString() ?? input.flowExpiresAt,
      },
      buildNextState: (current) => ({
        pendingAction:
          input.pendingAction !== undefined
            ? (input.pendingAction as unknown as Prisma.JsonValue | null)
            : current.pendingAction,
        expiresAt:
          input.expiresAt !== undefined ? input.expiresAt : current.expiresAt,
        flow: input.flow !== undefined ? input.flow : current.flow,
        step: input.step !== undefined ? input.step : current.step,
        context:
          input.context !== undefined
            ? (input.context as unknown as Prisma.JsonValue | null)
            : current.context,
        flowExpiresAt:
          input.flowExpiresAt !== undefined
            ? input.flowExpiresAt
            : current.flowExpiresAt,
      }),
    });
  }

  // ── The single mutation path ─────────────────────────────────────────────

  /**
   * Every state change funnels through here so there is exactly one place
   * enforcing the concurrency contract:
   *
   *   1. tenant owns the conversation
   *   2. idempotency replay (fast path, outside the transaction)
   *   3. lock token still current
   *   4. inside ONE transaction:
   *        a. reserve the idempotency key (unique index serialises twins)
   *        b. read the row, build + validate the merged state
   *        c. compare-and-set on `version`, incrementing by exactly one
   *        d. store the result envelope on the ledger row
   *
   * A conflict, a validation failure or an infrastructure error all roll the
   * transaction back, so none of them can leave a partial write or a bumped
   * version behind.
   */
  private async _mutate(args: {
    tenantId: string;
    conversationId: string;
    operation: AgentStateOperation;
    options: MutationOptions;
    buildNextState: (current: MutableState) => MutableState;
    payloadForHash?: unknown;
    skipInvariants?: boolean;
    skipLockCheck?: boolean;
    onMissingRelease?: boolean;
    responseOverrides?: AgentStateExpiredFlags;
    maskPendingInResponse?: boolean;
  }): Promise<AgentStateResponse> {
    const started = performance.now();
    const {
      tenantId,
      conversationId,
      operation,
      options,
      buildNextState,
      skipInvariants,
      skipLockCheck,
      responseOverrides,
      maskPendingInResponse,
    } = args;
    this.observability?.enrich({ tenantId, conversationId });

    const contactId = await this._assertConversationBelongsToTenant(
      tenantId,
      conversationId,
    );

    const requestHash = this._hashRequest(operation, args.payloadForHash);

    // Fast path: this key already produced a result.
    const prior = await this.prisma.conversationAgentStateMutation.findUnique({
      where: {
        tenantId_conversationId_idempotencyKey: {
          tenantId,
          conversationId,
          idempotencyKey: options.idempotencyKey,
        },
      },
    });
    if (prior) {
      try {
        const replay = this._replayOrReject(
          prior,
          operation,
          requestHash,
          options,
        );
        this.metrics?.observeStateMutation(operation, 'replay');
        await this.operationalEvents?.record({
          tenantId,
          conversationId,
          eventCode: 'agent_state.mutation.replayed',
          stage: 'state_mutation',
          outcome: 'replay',
          durationMs: performance.now() - started,
          attributes: {
            operation,
            expectedVersion: options.expectedVersion,
            resultVersion: replay.version,
            replayed: true,
          },
        });
        return replay;
      } catch (error: unknown) {
        const code = this._stateErrorCode(error);
        this.metrics?.observeStateMutation(operation, 'rejected', code);
        await this.operationalEvents?.record({
          tenantId,
          conversationId,
          eventCode: 'agent_state.mutation.rejected',
          stage: 'state_mutation',
          outcome: 'rejected',
          errorCode: code,
          durationMs: performance.now() - started,
          attributes: { operation, expectedVersion: options.expectedVersion },
        });
        throw error;
      }
    }

    // A stale execution must not write. Postgres would also reject it via the
    // version CAS, but failing here gives the caller the precise reason.
    if (!skipLockCheck && options.lockToken) {
      const held = await this.locks.isHeld(
        tenantId,
        conversationId,
        options.lockToken,
      );
      if (!held) {
        this.metrics?.observeStateMutation(
          operation,
          'rejected',
          'CONVERSATION_LOCK_LOST',
        );
        await this.operationalEvents?.record({
          tenantId,
          conversationId,
          eventCode: 'agent_state.mutation.rejected',
          stage: 'state_mutation',
          outcome: 'rejected',
          errorCode: 'CONVERSATION_LOCK_LOST',
          durationMs: performance.now() - started,
          attributes: { operation, expectedVersion: options.expectedVersion },
        });
        throw new ConversationLockLostError();
      }
    }

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        // (a) Reserve the key first. Two identical concurrent requests
        //     serialise on this unique index: the second blocks here until
        //     the first commits, then fails with P2002 and replays below.
        await tx.conversationAgentStateMutation.create({
          data: {
            tenantId,
            conversationId,
            idempotencyKey: options.idempotencyKey,
            operation,
            requestHash,
            resultVersion: 0,
            responseSnapshot: {},
            expiresAt: new Date(Date.now() + this._idempotencyTtlMs()),
          },
        });

        // (b) Read + merge + validate.
        const current = await tx.conversationAgentState.findUnique({
          where: { conversationId },
        });
        const observedVersion = current?.version ?? 0;
        if (observedVersion !== options.expectedVersion) {
          throw new StateVersionConflictError(
            options.expectedVersion,
            observedVersion,
          );
        }

        const currentState: MutableState = current
          ? {
              pendingAction: current.pendingAction,
              expiresAt: current.expiresAt,
              flow: current.flow,
              step: current.step,
              context: current.context,
              flowExpiresAt: current.flowExpiresAt,
            }
          : EMPTY_STATE;

        const next = buildNextState(currentState);
        if (!skipInvariants) this._assertValidState(next);
        await this._assertStateIdsAreOurs(
          tx,
          tenantId,
          contactId,
          next.context as AgentFlowContext | null,
          next.pendingAction as unknown as PendingActionPayload | null,
        );

        // (c) Compare-and-set.
        let written: StateRow;
        if (!current) {
          if (options.expectedVersion !== 0) {
            throw new StateVersionConflictError(options.expectedVersion, 0);
          }
          written = await tx.conversationAgentState.create({
            data: {
              conversation: { connect: { id: conversationId } },
              tenant: { connect: { id: tenantId } },
              pendingAction: this._jsonForWrite(next.pendingAction),
              expiresAt: next.expiresAt,
              flow: next.flow,
              step: next.step,
              context: this._jsonForWrite(next.context),
              flowExpiresAt: next.flowExpiresAt,
              version: 1,
            },
          });
        } else {
          const updated = await tx.conversationAgentState.updateMany({
            where: {
              conversationId,
              tenantId,
              version: options.expectedVersion,
            },
            data: {
              pendingAction: this._jsonForWrite(next.pendingAction),
              expiresAt: next.expiresAt,
              flow: next.flow,
              step: next.step,
              context: this._jsonForWrite(next.context),
              flowExpiresAt: next.flowExpiresAt,
              version: { increment: 1 },
            },
          });
          if (updated.count !== 1) {
            // Lost the race between our read and our write.
            const now = await tx.conversationAgentState.findUnique({
              where: { conversationId },
              select: { version: true },
            });
            throw new StateVersionConflictError(
              options.expectedVersion,
              now?.version ?? observedVersion,
            );
          }
          written = await tx.conversationAgentState.findUniqueOrThrow({
            where: { conversationId },
          });
        }

        const response = this._toResponse(
          maskPendingInResponse
            ? { ...written, pendingAction: null, expiresAt: null }
            : written,
          responseOverrides ?? { flow: false, pending: false },
        );

        // (d) Record the outcome in the SAME transaction, so a replay after a
        //     process restart still finds it.
        await tx.conversationAgentStateMutation.update({
          where: {
            tenantId_conversationId_idempotencyKey: {
              tenantId,
              conversationId,
              idempotencyKey: options.idempotencyKey,
            },
          },
          data: {
            resultVersion: response.version,
            responseSnapshot: response as unknown as Prisma.InputJsonValue,
          },
        });

        return response;
      });
      this.metrics?.observeStateMutation(operation, 'success');
      await this.operationalEvents?.record({
        tenantId,
        conversationId,
        eventCode: 'agent_state.mutation.completed',
        stage: 'state_mutation',
        outcome: 'success',
        durationMs: performance.now() - started,
        attributes: {
          operation,
          expectedVersion: options.expectedVersion,
          resultVersion: result.version,
          replayed: false,
        },
      });
      return result;
    } catch (err) {
      let failure: unknown = err;
      if (this._isUniqueViolation(err)) {
        // A twin request won the key while we were mid-flight. Replay its
        // committed result instead of executing twice — and never surface a
        // raw constraint error as a 500.
        const winner =
          await this.prisma.conversationAgentStateMutation.findUnique({
            where: {
              tenantId_conversationId_idempotencyKey: {
                tenantId,
                conversationId,
                idempotencyKey: options.idempotencyKey,
              },
            },
          });
        if (winner) {
          try {
            const replay = this._replayOrReject(
              winner,
              operation,
              requestHash,
              options,
            );
            this.metrics?.observeStateMutation(operation, 'replay');
            await this.operationalEvents?.record({
              tenantId,
              conversationId,
              eventCode: 'agent_state.mutation.replayed',
              stage: 'state_mutation',
              outcome: 'replay',
              durationMs: performance.now() - started,
              attributes: {
                operation,
                expectedVersion: options.expectedVersion,
                resultVersion: replay.version,
                replayed: true,
              },
            });
            return replay;
          } catch (replayError: unknown) {
            failure = replayError;
          }
        }
      }
      const code = this._stateErrorCode(failure);
      this.metrics?.observeStateMutation(operation, 'failure', code);
      await this.operationalEvents?.record({
        tenantId,
        conversationId,
        eventCode: 'agent_state.mutation.failed',
        stage: 'state_mutation',
        outcome: 'failure',
        errorCode: code,
        durationMs: performance.now() - started,
        attributes: { operation, expectedVersion: options.expectedVersion },
      });
      this.structured?.warn(
        'agent_state.mutation.failed',
        'state_mutation',
        'failure',
        {
          tenantId,
          conversationId,
          errorCode: code,
          durationMs: performance.now() - started,
          attributes: { operation, expectedVersion: options.expectedVersion },
        },
      );
      throw failure;
    }
  }

  private _stateErrorCode(error: unknown): string {
    if (error instanceof HttpException) {
      const response = error.getResponse();
      if (
        response &&
        typeof response === 'object' &&
        typeof (response as { code?: unknown }).code === 'string'
      ) {
        return (response as { code: string }).code;
      }
      return `HTTP_${error.getStatus()}`;
    }
    return 'STATE_MUTATION_FAILED';
  }

  private _replayOrReject(
    record: {
      operation: string;
      requestHash: string;
      responseSnapshot: Prisma.JsonValue;
    },
    operation: AgentStateOperation,
    requestHash: string,
    options: MutationOptions,
  ): AgentStateResponse {
    if (record.operation !== operation || record.requestHash !== requestHash) {
      throw new IdempotencyKeyReusedError(options.idempotencyKey);
    }
    return record.responseSnapshot as unknown as AgentStateResponse;
  }

  // ── Validation ───────────────────────────────────────────────────────────

  /** Domain invariants for the flow layer (Point 2 §3.9). */
  private _assertValidState(state: MutableState): void {
    const fail = (reason: string): never => {
      throw new InvalidStateError(reason);
    };

    const flow = state.flow as AgentFlow | null;
    const step = state.step as AgentStep | null;
    const ctx = (state.context as AgentFlowContext | null) ?? {};
    const pending =
      state.pendingAction as unknown as PendingActionPayload | null;

    if (flow === null) {
      if (step !== null) fail('step exige um flow ativo');
      if (state.flowExpiresAt !== null)
        fail('flowExpiresAt exige um flow ativo');
      if (state.context !== null) fail('context exige um flow ativo');
      return;
    }

    if (!AGENT_FLOWS.includes(flow)) fail(`flow desconhecido '${flow}'`);
    if (step === null) fail('flow ativo exige um step');
    if (!VALID_STEPS_PER_FLOW[flow].includes(step!)) {
      fail(`step '${step}' não pertence ao flow '${flow}'`);
    }
    if (state.flowExpiresAt === null) fail('flow ativo exige flowExpiresAt');

    switch (step) {
      case 'AWAITING_DOCTOR':
        if (
          !Array.isArray(ctx.offeredDoctors) ||
          ctx.offeredDoctors.length === 0
        ) {
          fail('AWAITING_DOCTOR exige offeredDoctors não-vazio');
        }
        break;
      case 'AWAITING_DATE':
        if (flow === 'SCHEDULE' && !ctx.doctorId) {
          fail('AWAITING_DATE em SCHEDULE exige doctorId no contexto');
        }
        if (flow === 'RESCHEDULE' && !ctx.appointmentId) {
          fail('AWAITING_DATE em RESCHEDULE exige appointmentId no contexto');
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
        if (!pending) fail('AWAITING_CONFIRMATION exige uma pendingAction');
        if (pending!.kind === 'schedule') {
          const reservationRef =
            ctx.reservationId ??
            (pending!.payload?.reservation_id as string | undefined);
          if (!reservationRef) {
            fail(
              'AWAITING_CONFIRMATION de schedule exige a referência da reserva',
            );
          }
        }
        if (pending!.kind === 'reschedule') {
          const payload = pending!.payload ?? {};
          const appointmentRef =
            ctx.appointmentId ??
            (payload.event_id as string | undefined) ??
            (payload.appointment_id as string | undefined);
          const reservationRef =
            ctx.reservationId ?? (payload.reservation_id as string | undefined);
          const rescheduleRef =
            ctx.rescheduleId ?? (payload.reschedule_id as string | undefined);
          if (!appointmentRef || !reservationRef || !rescheduleRef) {
            fail(
              'AWAITING_CONFIRMATION de reschedule exige consulta, tentativa e reserva',
            );
          }
          if (
            !Number.isInteger(
              ctx.appointmentVersion ?? payload.event_version,
            ) ||
            !Number.isInteger(
              ctx.reservationVersion ?? payload.reservation_version,
            )
          ) {
            fail(
              'AWAITING_CONFIRMATION de reschedule exige versões estruturadas',
            );
          }
        }
        break;
      }
    }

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
   * Ownership guard for every executable id carried by either state layer.
   *
   * Professionals and offered slots only need to belong to the TENANT — a
   * doctor is shared by the whole clinic. Appointments and reservations are
   * per-patient, so they must additionally belong to the CONTACT this
   * conversation is with: a tenant-only check still let one patient's flow
   * reference another patient's appointment, which the next option pick would
   * happily cancel or move.
   *
   * The pending payload matters as much as context: it is what the next turn
   * actually sends to the event endpoints. Two batched queries, never one per
   * item.
   */
  private async _assertStateIdsAreOurs(
    tx: Prisma.TransactionClient,
    tenantId: string,
    conversationContactId: string | null,
    context: AgentFlowContext | null,
    pendingAction: PendingActionPayload | null,
  ): Promise<void> {
    const professionalIds = new Set<string>();
    const appointmentIds = new Set<string>();
    const reservationIds = new Set<string>();
    const rescheduleIds = new Set<string>();

    if (context?.doctorId) professionalIds.add(context.doctorId);
    for (const o of context?.offeredDoctors ?? []) {
      if (o?.doctorId) professionalIds.add(o.doctorId);
    }
    for (const o of context?.offeredSlots ?? []) {
      if (o?.doctorId) professionalIds.add(o.doctorId);
    }
    for (const o of context?.offeredAppointments ?? []) {
      if (o?.doctorId) professionalIds.add(o.doctorId);
      if (o?.appointmentId) appointmentIds.add(o.appointmentId);
    }
    if (context?.appointmentId) appointmentIds.add(context.appointmentId);
    if (context?.reservationId) reservationIds.add(context.reservationId);
    if (context?.rescheduleId) rescheduleIds.add(context.rescheduleId);

    // pendingAction is the value apply_pending_node actually executes on the
    // next turn. Validating only the mirrored context still allowed a crafted
    // payload to cancel/move another patient's event or confirm their
    // reservation inside the same tenant.
    const pendingPayload = pendingAction?.payload ?? {};
    if (pendingAction?.kind === 'schedule') {
      const id = pendingPayload.reservation_id;
      if (typeof id === 'string' && id) reservationIds.add(id);
    } else if (
      pendingAction?.kind === 'cancel' ||
      pendingAction?.kind === 'reschedule'
    ) {
      const id = pendingPayload.event_id ?? pendingPayload.appointment_id;
      if (typeof id === 'string' && id) appointmentIds.add(id);
      if (pendingAction?.kind === 'reschedule') {
        const reservationId = pendingPayload.reservation_id;
        const rescheduleId = pendingPayload.reschedule_id;
        if (typeof reservationId === 'string' && reservationId) {
          reservationIds.add(reservationId);
        }
        if (typeof rescheduleId === 'string' && rescheduleId) {
          rescheduleIds.add(rescheduleId);
        }
      }
    }

    if (professionalIds.size > 0) {
      const found = await tx.professional.findMany({
        where: { id: { in: [...professionalIds] }, tenantId },
        select: { id: true },
      });
      const ours = new Set(found.map((p) => p.id));
      const foreign = [...professionalIds].filter((id) => !ours.has(id));
      if (foreign.length > 0) {
        throw new InvalidStateError(
          `profissional(is) fora do tenant: ${foreign.join(', ')}`,
        );
      }
    }

    if (rescheduleIds.size > 0) {
      if (!conversationContactId) {
        throw new InvalidStateError(
          'conversa sem contato não pode referenciar reagendamento',
        );
      }
      const attempts = await tx.eventReschedule.findMany({
        where: {
          id: { in: [...rescheduleIds] },
          tenantId,
          status: 'PENDING',
          originalEvent: {
            contactId: conversationContactId,
            status: 'scheduled',
          },
          reservationEvent: {
            contactId: conversationContactId,
            status: 'reserved',
          },
        },
        select: {
          id: true,
          originalEventId: true,
          reservationEventId: true,
        },
      });
      const ours = new Set(attempts.map((attempt) => attempt.id));
      const invalid = [...rescheduleIds].filter((id) => !ours.has(id));
      if (invalid.length > 0) {
        throw new InvalidStateError(
          `reagendamento(s) incompatível(is): ${invalid.join(', ')}`,
        );
      }
      for (const attempt of attempts) {
        if (
          !appointmentIds.has(attempt.originalEventId) ||
          !reservationIds.has(attempt.reservationEventId)
        ) {
          throw new InvalidStateError(
            `reagendamento ${attempt.id} não corresponde às referências persistidas`,
          );
        }
      }
    }

    const eventIds = new Set([...appointmentIds, ...reservationIds]);
    if (eventIds.size > 0) {
      // A conversation with no contact cannot legitimately reference any
      // patient-specific event.
      if (!conversationContactId) {
        throw new InvalidStateError(
          'conversa sem contato não pode referenciar consultas ou reservas',
        );
      }
      const found = await tx.event.findMany({
        where: {
          id: { in: [...eventIds] },
          tenantId,
          contactId: conversationContactId,
        },
        select: { id: true, status: true },
      });
      const ours = new Set(found.map((e) => e.id));
      const foreign = [...eventIds].filter((id) => !ours.has(id));
      if (foreign.length > 0) {
        throw new InvalidStateError(
          `consulta(s)/reserva(s) que não pertencem a este paciente: ${foreign.join(', ')}`,
        );
      }

      const byId = new Map(found.map((event) => [event.id, event.status]));
      const invalidAppointments = [...appointmentIds].filter(
        (id) => byId.get(id) !== 'scheduled',
      );
      if (invalidAppointments.length > 0) {
        throw new InvalidStateError(
          `consulta(s) em estado incompatível: ${invalidAppointments.join(', ')}`,
        );
      }
      const invalidReservations = [...reservationIds].filter(
        (id) => byId.get(id) !== 'reserved',
      );
      if (invalidReservations.length > 0) {
        throw new InvalidStateError(
          `reserva(s) em estado incompatível: ${invalidReservations.join(', ')}`,
        );
      }
    }
  }

  // ── internals ────────────────────────────────────────────────────────────

  private _idempotencyTtlMs(): number {
    const hours = Number(process.env.STATE_IDEMPOTENCY_TTL_HOURS ?? '24');
    return hours * 60 * 60 * 1000;
  }

  /**
   * Deterministic digest of operation + semantically relevant payload.
   * Object keys are sorted so JSON ordering cannot change the hash. Nothing
   * secret goes in — only the state fields the caller asked us to write.
   */
  private _hashRequest(
    operation: AgentStateOperation,
    payload: unknown,
  ): string {
    const canonical = (value: unknown): unknown => {
      if (value === null || typeof value !== 'object') return value ?? null;
      if (Array.isArray(value)) return value.map(canonical);
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) {
        const v: unknown = Reflect.get(value, key);
        if (v !== undefined) out[key] = canonical(v);
      }
      return out;
    };
    return createHash('sha256')
      .update(
        JSON.stringify({ operation, payload: canonical(payload ?? null) }),
      )
      .digest('hex');
  }

  private _isUniqueViolation(err: unknown): boolean {
    return (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    );
  }

  /**
   * Best-effort release of the pre-reservation of an expired pending action.
   *
   *   'not-needed' — nothing to free (no reservation, or already settled)
   *   'released'   — slot returned to the pool
   *   'failed'     — unexpected error; caller KEEPS the reference to retry
   */
  private async _releaseReservationIfAny(
    tenantId: string,
    pendingAction: Prisma.JsonValue | null,
  ): Promise<'released' | 'not-needed' | 'failed'> {
    const pending = pendingAction as unknown as PendingActionPayload | null;
    if (!pending) return 'not-needed';
    if (pending.kind === 'reschedule') {
      const reservationId = pending.payload?.reservation_id as
        | string
        | undefined;
      const rescheduleId = pending.payload?.reschedule_id as string | undefined;
      if (!reservationId || !rescheduleId || !this.reschedules) {
        return 'not-needed';
      }
      try {
        const released = await this.reschedules.expirePendingAttempt(
          tenantId,
          rescheduleId,
          reservationId,
        );
        return released ? 'released' : 'failed';
      } catch {
        this.logger.error(
          `Falha inesperada ao expirar reagendamento ${rescheduleId}; ` +
            'mantendo as referências para nova tentativa; detalhes omitidos',
        );
        return 'failed';
      }
    }
    if (pending.kind !== 'schedule') return 'not-needed';
    const reservationId = pending.payload?.reservation_id as string | undefined;
    if (!reservationId) return 'not-needed';
    try {
      await this.eventsService.releaseReservation(tenantId, reservationId);
      return 'released';
    } catch (err) {
      if (
        err instanceof NotFoundException ||
        err instanceof BadRequestException
      ) {
        return 'not-needed';
      }
      this.logger.error(
        `Falha inesperada ao liberar reserva ${reservationId} de pending expirado; ` +
          'mantendo a referência para nova tentativa; detalhes omitidos',
      );
      this.structured?.error(
        'reservation.expiration_release.failed',
        'state_expiration',
        'RESERVATION_RELEASE_FAILED',
        {
          tenantId,
          attributes: { operation: 'releaseReservation' },
        },
      );
      return 'failed';
    }
  }

  /** Returns the conversation's contactId (may be null) or throws 404. */
  private async _assertConversationBelongsToTenant(
    tenantId: string,
    conversationId: string,
  ): Promise<string | null> {
    const conv = await this.prisma.conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { id: true, contactId: true },
    });
    if (!conv) throw new ConversationNotFoundError();
    return conv.contactId;
  }

  private _isExpired(expiresAt: Date | null): boolean {
    return expiresAt !== null && expiresAt.getTime() <= Date.now();
  }

  private _jsonForWrite(
    value: unknown,
  ): Prisma.InputJsonValue | typeof Prisma.JsonNull {
    if (value === null || value === undefined) return Prisma.JsonNull;
    return value;
  }

  private _emptyResponse(
    conversationId: string,
    version: number,
  ): AgentStateResponse {
    return {
      conversationId,
      pendingAction: null,
      expiresAt: null,
      flow: null,
      step: null,
      context: null,
      flowExpiresAt: null,
      version,
      updatedAt: new Date().toISOString(),
      expired: { flow: false, pending: false },
    };
  }

  private _toResponse(
    row: StateRow,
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

/** The six mutable columns, as carried between read → merge → write. */
interface MutableState {
  pendingAction: Prisma.JsonValue | null;
  expiresAt: Date | null;
  flow: string | null;
  step: string | null;
  context: Prisma.JsonValue | null;
  flowExpiresAt: Date | null;
}

const EMPTY_STATE: MutableState = {
  pendingAction: null,
  expiresAt: null,
  flow: null,
  step: null,
  context: null,
  flowExpiresAt: null,
};
