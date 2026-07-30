import { Body, Controller, Get, Post, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { Public } from '../auth/decorators/public.decorator';
import { KnowledgeScope } from '../generated/prisma/enums';
import { AiServiceService } from './ai-service.service';

class RagQueryDto {
  @IsString()
  query: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  topK?: number;

  @IsOptional()
  @IsEnum(KnowledgeScope)
  knowledgeScope?: KnowledgeScope;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  minRelevance?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  documentIds?: string[];
}

@ApiTags('AI Service')
@ApiBearerAuth()
@Controller('ai')
export class AiServiceController {
  constructor(private readonly aiServiceService: AiServiceService) {}

  @Public()
  @Get('health')
  health() {
    return this.aiServiceService.health();
  }

  @Post('rag/query')
  async ragQuery(
    @Body() dto: RagQueryDto,
    @Request() req: { user: { tenantId: string } },
  ) {
    return this.aiServiceService.queryRag(
      dto.query,
      req.user.tenantId,
      dto.topK,
      dto.knowledgeScope,
      dto.minRelevance,
      dto.documentIds,
    );
  }
}
