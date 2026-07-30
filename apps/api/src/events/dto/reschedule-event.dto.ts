import {
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * Every conversational reschedule mutation is tied to the conversation that
 * owns the patient. The lock token is optional only for deterministic direct
 * test callers; whenever a token is supplied it is verified fail-closed.
 * PostgreSQL CAS remains the correctness boundary in both cases.
 */
export class RescheduleMutationContextDto {
  @IsUUID()
  conversationId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  idempotencyKey: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  lockToken?: string;
}

export class ReserveRescheduleDto extends RescheduleMutationContextDto {
  @IsDateString()
  startsAt: string;

  @IsInt()
  @Min(1)
  expectedEventVersion: number;
}

export class SettleRescheduleDto extends RescheduleMutationContextDto {
  @IsInt()
  @Min(1)
  expectedEventVersion: number;

  @IsInt()
  @Min(1)
  expectedReservationVersion: number;
}
