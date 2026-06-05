import { IsArray, IsBoolean, IsEnum, IsOptional, IsString } from 'class-validator';
import { TenantVertical } from '../../generated/prisma/enums';

export class CreateAgentDto {
  @IsString()
  name: string;

  @IsString()
  agentType: string;

  @IsOptional()
  @IsEnum(TenantVertical)
  vertical?: TenantVertical;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  instructions?: string;

  @IsOptional()
  @IsArray()
  allowedTools?: string[];

  @IsOptional()
  @IsArray()
  forbiddenActions?: string[];

  @IsOptional()
  @IsBoolean()
  approvalRequired?: boolean;
}
