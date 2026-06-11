import { Body, Controller, Get, Param, Patch, Post, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ConversationsService } from './conversations.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { SendMessageDto } from './dto/send-message.dto';

interface AuthRequest {
  user: { sub: string; tenantId: string };
}

@ApiTags('Conversations')
@ApiBearerAuth()
@Controller('conversations')
export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  @Get()
  listThreads(@Request() req: AuthRequest) {
    return this.conversationsService.listThreads(req.user.tenantId);
  }

  @Post()
  createThread(@Body() dto: CreateConversationDto, @Request() req: AuthRequest) {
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
    return this.conversationsService.updateStatus(req.user.tenantId, id, dto.status);
  }

  @Post(':id/messages')
  sendMessage(
    @Param('id') id: string,
    @Body() dto: SendMessageDto,
    @Request() req: AuthRequest,
  ) {
    return this.conversationsService.sendMessage(req.user.tenantId, id, req.user.sub, dto.content);
  }
}
