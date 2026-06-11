import { Controller, Get, Query, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ReportsService } from './reports.service';

interface AuthRequest {
  user: { tenantId: string };
}

@ApiTags('Reports')
@ApiBearerAuth()
@Controller('reports')
export class ReportsController {
  constructor(private readonly reportsService: ReportsService) {}

  @Get('summary')
  getSummary(
    @Request() req: AuthRequest,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const toDate = to ? new Date(to) : new Date();
    const fromDate = from ? new Date(from) : new Date(Date.now() - 30 * 86_400_000);
    return this.reportsService.getSummary(req.user.tenantId, fromDate, toDate);
  }

  @Get('ai-usage')
  getAiUsage(
    @Request() req: AuthRequest,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const toDate = to ? new Date(to) : new Date();
    const fromDate = from ? new Date(from) : new Date(Date.now() - 30 * 86_400_000);
    return this.reportsService.getAiUsage(req.user.tenantId, fromDate, toDate);
  }
}
