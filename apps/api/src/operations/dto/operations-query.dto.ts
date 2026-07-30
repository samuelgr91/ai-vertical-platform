import { Type } from 'class-transformer';
import {
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class OperationsRangeQueryDto {
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;
}

export class OperationsEventsQueryDto extends OperationsRangeQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(48)
  stage?: string;

  @IsOptional()
  @IsString()
  @MaxLength(24)
  outcome?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  eventCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  correlationId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 25;
}
