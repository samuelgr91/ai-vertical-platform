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

export class UpsertPendingActionDto {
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
