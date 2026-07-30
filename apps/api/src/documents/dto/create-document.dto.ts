import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { KnowledgeScope } from '../../generated/prisma/enums';

export class DocumentGovernanceDto {
  @ApiPropertyOptional({ enum: KnowledgeScope })
  @IsOptional()
  @IsEnum(KnowledgeScope)
  knowledgeScope?: KnowledgeScope;

  @ApiPropertyOptional({
    description:
      'Stable source identifier. Supplying an existing key creates its next immutable version.',
  })
  @IsOptional()
  @IsUUID()
  sourceKey?: string;

  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsDateString()
  validFrom?: string;

  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsDateString()
  validUntil?: string;
}

export class UploadDocumentOptionsDto extends DocumentGovernanceDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  contactId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  caseId?: string;
}

export class CreateDocumentDto extends DocumentGovernanceDto {
  @ApiProperty()
  @IsString()
  title: string;

  @ApiProperty()
  @IsString()
  documentType: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  contactId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  caseId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  sizeKb?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  uploadedBy?: string;
}
