import { Body, Controller, Get, Post, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { AiServiceService } from './ai-service.service';

class RagQueryDto {
  query: string;
  topK?: number;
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
  async ragQuery(@Body() dto: RagQueryDto, @Request() req: { user: { tenantId: string } }) {
    return this.aiServiceService.queryRag(dto.query, req.user.tenantId, dto.topK);
  }
}
