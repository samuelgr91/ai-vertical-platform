import { Body, Controller, Get, Param, Post, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ApprovalsService } from './approvals.service';

interface AuthRequest {
  user: { sub: string; tenantId: string };
}

class DecideDto {
  decision: 'approved' | 'rejected';
}

@ApiTags('Approvals')
@ApiBearerAuth()
@Controller('approvals')
export class ApprovalsController {
  constructor(private readonly approvalsService: ApprovalsService) {}

  @Get()
  list(@Request() req: AuthRequest) {
    return this.approvalsService.list(req.user.tenantId);
  }

  @Post(':id')
  decide(
    @Param('id') id: string,
    @Body() dto: DecideDto,
    @Request() req: AuthRequest,
  ) {
    return this.approvalsService.decide(req.user.tenantId, id, dto.decision, req.user.sub);
  }
}
