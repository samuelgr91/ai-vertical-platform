import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

import { MutationEnvelopeDto } from './mutation-envelope.dto';

export class PendingActionDto {
  @IsString()
  @IsIn(['schedule', 'cancel', 'reschedule'])
  kind!: 'schedule' | 'cancel' | 'reschedule';

  @IsObject()
  payload!: Record<string, unknown>;

  @IsString()
  @MaxLength(2000)
  summary!: string;
}

/**
 * Point 3: extends the concurrency envelope, so expectedVersion and
 * idempotencyKey are mandatory here exactly like on every other mutation.
 */
export class UpsertPendingActionDto extends MutationEnvelopeDto {
  @ValidateNested()
  @Type(() => PendingActionDto)
  pendingAction!: PendingActionDto;

  // ISO-8601 string. Null/absent means "no explicit expiry" — the client
  // (agent) is responsible for deciding, e.g. reservedUntil from the reserve
  // endpoint for schedule, or now+CONFIRMATION_TTL for cancel/reschedule.
  @IsOptional()
  @IsDateString()
  expiresAt?: string | null;
}
