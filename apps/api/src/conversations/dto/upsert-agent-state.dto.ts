import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import {
  AGENT_FLOWS,
  AGENT_STEPS,
  AgentFlow,
  AgentStep,
} from '../conversation-agent-state.service';
import { MutationEnvelopeDto } from './mutation-envelope.dto';
import { PendingActionDto } from './upsert-pending-action.dto';

// Individual option shapes for validation of context.offered* arrays.
// Each carries only the minimum needed for deterministic resolution: a
// numeric option index (patient says "a segunda opção" → 2), the target
// identity (doctorId / appointmentId), and enough temporal info to render
// or reserve without re-consulting the source of truth from scratch.

export class OfferedDoctorDto {
  @IsInt() @Min(1) @Max(20) option!: number;
  @IsString() @MaxLength(64) doctorId!: string;
  @IsString() @MaxLength(200) doctorName!: string;
}

export class OfferedAppointmentDto {
  @IsInt() @Min(1) @Max(20) option!: number;
  @IsString() @MaxLength(64) appointmentId!: string;
  @IsDateString() starts!: string;
  @IsString() @MaxLength(64) doctorId!: string;
  @IsOptional() @IsString() @MaxLength(200) doctorName?: string;
}

export class OfferedSlotDto {
  @IsInt() @Min(1) @Max(20) option!: number;
  @IsDateString() start!: string;
  @IsOptional() @IsDateString() end?: string;
  @IsString() @MaxLength(64) doctorId!: string;
}

const PERIODS = ['manhã', 'tarde', 'noite', 'qualquer'] as const;

export class AgentFlowContextDto {
  @IsOptional() @IsString() @MaxLength(64) doctorId?: string;
  @IsOptional() @IsString() @MaxLength(200) doctorName?: string;
  @IsOptional() @IsString() @MaxLength(64) specialtyId?: string;

  // YYYY-MM-DD — kept as string, no timezone attached (BRT wall clock).
  @IsOptional() @IsString() @MaxLength(10) requestedDate?: string;
  // HH:MM — 24h BRT.
  @IsOptional() @IsString() @MaxLength(5) requestedTime?: string;
  @IsOptional() @IsIn(PERIODS) requestedPeriod?: (typeof PERIODS)[number];

  @IsOptional() @IsString() @MaxLength(64) appointmentId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => OfferedDoctorDto)
  offeredDoctors?: OfferedDoctorDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => OfferedAppointmentDto)
  offeredAppointments?: OfferedAppointmentDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => OfferedSlotDto)
  offeredSlots?: OfferedSlotDto[];

  @IsOptional() @IsInt() @Min(1) @Max(20) selectedOption?: number;
  @IsOptional() @IsString() @MaxLength(64) rescheduleId?: string;
  @IsOptional() @IsInt() @Min(1) appointmentVersion?: number;
  @IsOptional() @IsString() @MaxLength(64) reservationId?: string;
  @IsOptional() @IsInt() @Min(1) reservationVersion?: number;
  @IsOptional() @IsDateString() reservedUntil?: string;
}

/**
 * Partial upsert. Fields absent from the body are left untouched in the DB;
 * explicit `null` clears the field. `pendingAction` uses the same shape the
 * Point 1 /pending-action endpoint already validates.
 *
 * Point 3: extends the concurrency envelope — expectedVersion and
 * idempotencyKey are required, so no caller can write without CAS.
 */
export class UpsertAgentStateDto extends MutationEnvelopeDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => PendingActionDto)
  pendingAction?: PendingActionDto | null;

  @IsOptional() @IsDateString() expiresAt?: string | null;

  @IsOptional() @IsIn([...AGENT_FLOWS, null] as const) flow?: AgentFlow | null;
  @IsOptional() @IsIn([...AGENT_STEPS, null] as const) step?: AgentStep | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => AgentFlowContextDto)
  context?: AgentFlowContextDto | null;

  @IsOptional() @IsDateString() flowExpiresAt?: string | null;
}
