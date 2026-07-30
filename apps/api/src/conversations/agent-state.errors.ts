import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Point 3 — structured, testable failures for agent-state mutations.
 *
 * Every body carries a stable `code` so the FastAPI client can branch on it
 * instead of parsing prose. None of them ever echo another tenant's data:
 * the only identifiers returned are version numbers the caller already sent
 * or is entitled to see for its own conversation.
 */
export const AGENT_STATE_ERROR_CODES = [
  'INVALID_STATE',
  'CONVERSATION_NOT_FOUND',
  'STATE_VERSION_CONFLICT',
  'IDEMPOTENCY_KEY_REUSED',
  'CONVERSATION_LOCK_LOST',
  'PRECONDITION_REQUIRED',
  'CONVERSATION_LOCK_UNAVAILABLE',
] as const;
export type AgentStateErrorCode = (typeof AGENT_STATE_ERROR_CODES)[number];

/** 400 — the merged state would be impossible, or an id is not ours. */
export class InvalidStateError extends HttpException {
  constructor(reason: string) {
    super(
      {
        code: 'INVALID_STATE' satisfies AgentStateErrorCode,
        stage: 'state_validation',
        message: reason,
      },
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** 404 — conversation missing, or owned by a different tenant. */
export class ConversationNotFoundError extends HttpException {
  constructor() {
    super(
      {
        code: 'CONVERSATION_NOT_FOUND' satisfies AgentStateErrorCode,
        stage: 'state_lookup',
        message: 'Conversa não encontrada',
      },
      HttpStatus.NOT_FOUND,
    );
  }
}

/**
 * 409 — the caller wrote against a version that is no longer current. The
 * body carries both numbers so the client can decide whether re-reading and
 * restarting is safe; it must never blind-retry the same patch.
 */
export class StateVersionConflictError extends HttpException {
  constructor(expectedVersion: number, currentVersion: number) {
    super(
      {
        code: 'STATE_VERSION_CONFLICT' satisfies AgentStateErrorCode,
        stage: 'state_mutation',
        message: 'A versão do estado mudou desde a leitura.',
        expectedVersion,
        currentVersion,
      },
      HttpStatus.CONFLICT,
    );
  }
}

/** 409 — same idempotency key, different operation or payload. */
export class IdempotencyKeyReusedError extends HttpException {
  constructor(idempotencyKey: string) {
    super(
      {
        code: 'IDEMPOTENCY_KEY_REUSED' satisfies AgentStateErrorCode,
        stage: 'state_mutation',
        message:
          'Esta chave de idempotência já foi usada para outra operação ou outro payload.',
        idempotencyKey,
      },
      HttpStatus.CONFLICT,
    );
  }
}

/**
 * 423 — the caller's lock token is no longer the conversation's owner, so a
 * newer execution has taken over. Its write must not land.
 */
export class ConversationLockLostError extends HttpException {
  constructor() {
    super(
      {
        code: 'CONVERSATION_LOCK_LOST' satisfies AgentStateErrorCode,
        stage: 'lock',
        message: 'O lock da conversa foi perdido; a execução não pode gravar.',
      },
      HttpStatus.LOCKED,
    );
  }
}

/** 428 — mutation attempted without expectedVersion / idempotencyKey. */
export class PreconditionRequiredError extends HttpException {
  constructor(missing: string) {
    super(
      {
        code: 'PRECONDITION_REQUIRED' satisfies AgentStateErrorCode,
        stage: 'state_mutation',
        message: `Mutação exige ${missing}.`,
      },
      428,
    );
  }
}

/** 503 — could not acquire the conversation lock within the wait budget. */
export class ConversationLockUnavailableError extends HttpException {
  constructor(reason: string) {
    super(
      {
        code: 'CONVERSATION_LOCK_UNAVAILABLE' satisfies AgentStateErrorCode,
        stage: 'lock',
        message: `Não foi possível coordenar a conversa agora: ${reason}`,
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
}
