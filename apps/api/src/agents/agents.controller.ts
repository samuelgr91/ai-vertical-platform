import { Body, Controller, Get, Param, Patch, Post, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AgentsService } from './agents.service';
import { CreateAgentDto } from './dto/create-agent.dto';

interface AuthRequest {
  user: { sub: string; tenantId: string };
}

class RunAgentDto {
  input: string;
  conversationId?: string;
}

@ApiTags('Agents')
@ApiBearerAuth()
@Controller('agents')
export class AgentsController {
  constructor(private readonly agentsService: AgentsService) {}

  @Get()
  list(@Request() req: AuthRequest) {
    return this.agentsService.list(req.user.tenantId);
  }

  @Post()
  create(@Body() dto: CreateAgentDto, @Request() req: AuthRequest) {
    return this.agentsService.create(req.user.tenantId, dto);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @Request() req: AuthRequest) {
    return this.agentsService.findOne(req.user.tenantId, id);
  }

  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: Partial<CreateAgentDto> & { status?: string },
    @Request() req: AuthRequest,
  ) {
    return this.agentsService.update(req.user.tenantId, id, dto);
  }

  @Post(':id/run')
  run(
    @Param('id') id: string,
    @Body() dto: RunAgentDto,
    @Request() req: AuthRequest,
  ) {
    return this.agentsService.triggerRun(
      req.user.tenantId,
      id,
      dto.input,
      dto.conversationId,
    );
  }
}
