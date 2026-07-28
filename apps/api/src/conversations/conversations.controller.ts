import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Request,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ConversationAgentStateService,
  UpsertAgentStateInput,
} from './conversation-agent-state.service';
import { ConversationsService } from './conversations.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { UpsertAgentStateDto } from './dto/upsert-agent-state.dto';
import { UpsertPendingActionDto } from './dto/upsert-pending-action.dto';

interface AuthRequest {
  user: { sub: string; tenantId: string };
}

@ApiTags('Conversations')
@ApiBearerAuth()
@Controller('conversations')
export class ConversationsController {
  constructor(
    private readonly conversationsService: ConversationsService,
    private readonly agentStateService: ConversationAgentStateService,
  ) {}

  @Get()
  listThreads(@Request() req: AuthRequest) {
    return this.conversationsService.listThreads(req.user.tenantId);
  }

  @Post()
  createThread(
    @Body() dto: CreateConversationDto,
    @Request() req: AuthRequest,
  ) {
    return this.conversationsService.createThread(req.user.tenantId, dto);
  }

  @Get(':id/messages')
  getMessages(@Param('id') id: string, @Request() req: AuthRequest) {
    return this.conversationsService.getMessages(req.user.tenantId, id);
  }

  @Patch(':id/status')
  updateStatus(
    @Param('id') id: string,
    @Body() dto: { status: string },
    @Request() req: AuthRequest,
  ) {
    return this.conversationsService.updateStatus(
      req.user.tenantId,
      id,
      dto.status,
    );
  }

  @Post(':id/messages')
  sendMessage(
    @Param('id') id: string,
    @Body() dto: SendMessageDto,
    @Request() req: AuthRequest,
  ) {
    return this.conversationsService.sendMessage(
      req.user.tenantId,
      id,
      req.user.sub,
      dto.content,
    );
  }

  // ── Agent cross-turn state (pending action for schedule/cancel/reschedule) ──

  @Get(':id/pending-action')
  getPendingAction(@Param('id') id: string, @Request() req: AuthRequest) {
    return this.agentStateService.getPendingAction(req.user.tenantId, id);
  }

  @Put(':id/pending-action')
  upsertPendingAction(
    @Param('id') id: string,
    @Body() dto: UpsertPendingActionDto,
    @Request() req: AuthRequest,
  ) {
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    return this.agentStateService.upsertPendingAction(
      req.user.tenantId,
      id,
      dto.pendingAction,
      expiresAt,
    );
  }

  @Delete(':id/pending-action')
  @HttpCode(HttpStatus.NO_CONTENT)
  async clearPendingAction(
    @Param('id') id: string,
    @Request() req: AuthRequest,
  ) {
    await this.agentStateService.clearPendingAction(req.user.tenantId, id);
  }

  // ── Full agent-state envelope (Point 2) ────────────────────────────────
  // Same tenant guard + internal-token auth as /pending-action. GET returns
  // the whole envelope (pending + flow layers + expired flags); PUT does a
  // partial upsert; DELETE wipes both layers idempotently.

  @Get(':id/agent-state')
  getAgentState(@Param('id') id: string, @Request() req: AuthRequest) {
    return this.agentStateService.getAgentState(req.user.tenantId, id);
  }

  @Put(':id/agent-state')
  upsertAgentState(
    @Param('id') id: string,
    @Body() dto: UpsertAgentStateDto,
    @Request() req: AuthRequest,
  ) {
    const input: UpsertAgentStateInput = {};
    if ('pendingAction' in dto) input.pendingAction = dto.pendingAction ?? null;
    if ('expiresAt' in dto)
      input.expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    if ('flow' in dto) input.flow = dto.flow ?? null;
    if ('step' in dto) input.step = dto.step ?? null;
    if ('context' in dto) input.context = dto.context ?? null;
    if ('flowExpiresAt' in dto)
      input.flowExpiresAt = dto.flowExpiresAt
        ? new Date(dto.flowExpiresAt)
        : null;
    return this.agentStateService.upsertAgentState(
      req.user.tenantId,
      id,
      input,
    );
  }

  @Delete(':id/agent-state')
  @HttpCode(HttpStatus.NO_CONTENT)
  async clearAgentState(@Param('id') id: string, @Request() req: AuthRequest) {
    await this.agentStateService.clearAgentState(req.user.tenantId, id);
  }
}
