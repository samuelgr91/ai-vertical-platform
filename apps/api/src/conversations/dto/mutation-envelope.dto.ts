import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/**
 * Point 3 — the concurrency preconditions every state mutation must carry.
 *
 * The contract is DTO-based (not headers) for ALL mutating routes, so there
 * is a single shape to validate, document and test. Clearing state uses
 * explicit POST .../clear endpoints rather than DELETE precisely so these
 * fields travel in a body like every other mutation.
 */
export class MutationEnvelopeDto {
  /**
   * The `version` the caller read before deciding. 0 means "I believe no row
   * exists yet"; a create is only accepted with 0. Mismatch → 409
   * STATE_VERSION_CONFLICT, and nothing is written.
   */
  @IsInt()
  @Min(0)
  expectedVersion!: number;

  /**
   * Stable per logical mutation, derived by the caller from the inbound
   * request id (see the AI service). Replaying it returns the stored result
   * without executing again or bumping the version; reusing it for a
   * different payload is rejected with 409 IDEMPOTENCY_KEY_REUSED.
   */
  @IsString()
  @MaxLength(200)
  idempotencyKey!: string;

  /**
   * Conversation lock token, when the caller holds one. A token that is no
   * longer the current owner is refused with 423 CONVERSATION_LOCK_LOST —
   * the version CAS would also stop it, this just names the cause.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  lockToken?: string | null;
}
