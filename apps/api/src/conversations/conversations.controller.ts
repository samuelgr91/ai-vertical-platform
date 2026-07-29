import {
  Body,
  Controller,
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
import { AgentQueueService } from '../queue/agent-queue.service';
import { InboundMessageProcessingService } from '../queue/inbound-message-processing.service';
import {
  ConversationAgentStateService,
  MutationOptions,
  UpsertAgentStateInput,
} from './conversation-agent-state.service';
import { ConversationsService } from './conversations.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { MutationEnvelopeDto } from './dto/mutation-envelope.dto';
import { ReprocessMessageDto } from './dto/reprocess-message.dto';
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
    private readonly agentQueueService: AgentQueueService,
    private readonly processingService: InboundMessageProcessingService,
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

  @Get(':id/messages/:messageId/processing')
  getMessageProcessing(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Request() req: AuthRequest,
  ) {
    return this.processingService.getProcessingStatus({
      tenantId: req.user.tenantId,
      conversationId: id,
      messageId,
    });
  }

  @Post(':id/messages/:messageId/reprocess')
  @HttpCode(HttpStatus.ACCEPTED)
  reprocessMessage(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Body() dto: ReprocessMessageDto,
    @Request() req: AuthRequest,
  ) {
    return this.agentQueueService.reprocessInboundMessage({
      tenantId: req.user.tenantId,
      conversationId: id,
      messageId,
      reason: dto.reason,
      reprocessedBy: req.user.sub,
    });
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
      envelopeOf(dto),
    );
  }

  /**
   * Point 3 — clearing is a mutation like any other, so it needs
   * expectedVersion + idempotencyKey. DELETE cannot carry them reliably, so
   * the old DELETE routes are gone: there is no path left that mutates state
   * without compare-and-set.
   */
  @Post(':id/pending-action/clear')
  // 200, not the POST default of 201: this settles existing state and returns
  // the resulting envelope; it never creates a new resource.
  @HttpCode(HttpStatus.OK)
  clearPendingAction(
    @Param('id') id: string,
    @Body() dto: MutationEnvelopeDto,
    @Request() req: AuthRequest,
  ) {
    return this.agentStateService.clearPendingAction(
      req.user.tenantId,
      id,
      envelopeOf(dto),
    );
  }

  // ── Full agent-state envelope (Points 2 + 3) ───────────────────────────
  // GET returns the whole envelope (pending + flow layers, `version` and the
  // expired flags). PUT does a partial upsert and POST .../clear wipes both
  // layers — both compare-and-set on `version` and are idempotent by key.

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
      envelopeOf(dto),
    );
  }

  @Post(':id/agent-state/clear')
  @HttpCode(HttpStatus.OK)
  clearAgentState(
    @Param('id') id: string,
    @Body() dto: MutationEnvelopeDto,
    @Request() req: AuthRequest,
  ) {
    return this.agentStateService.clearAgentState(
      req.user.tenantId,
      id,
      envelopeOf(dto),
    );
  }
}

/** Narrows any mutation DTO down to the concurrency preconditions. */
function envelopeOf(dto: MutationEnvelopeDto): MutationOptions {
  return {
    expectedVersion: dto.expectedVersion,
    idempotencyKey: dto.idempotencyKey,
    lockToken: dto.lockToken ?? null,
  };
}
