import { Body, Controller, Get, Param, Patch, Post, Query, Request, Res } from '@nestjs/common';
import type { Response } from 'express';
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

  @Get('runs')
  listRuns(@Request() req: AuthRequest, @Query('agentId') agentId?: string) {
    return this.agentsService.listRuns(req.user.tenantId, agentId);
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

  @Post(':id/run/stream')
  async streamRun(
    @Param('id') id: string,
    @Body() dto: RunAgentDto,
    @Request() req: AuthRequest,
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    await this.agentsService.streamRun(req.user.tenantId, id, dto.input, dto.conversationId, res);
  }
}
