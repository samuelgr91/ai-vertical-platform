import {
  BadRequestException,
  Controller,
  Get,
  Query,
  Request,
} from '@nestjs/common';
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
    const [fromDate, toDate] = this.range(from, to);
    return this.reportsService.getSummary(req.user.tenantId, fromDate, toDate);
  }

  @Get('ai-usage')
  getAiUsage(
    @Request() req: AuthRequest,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const [fromDate, toDate] = this.range(from, to);
    return this.reportsService.getAiUsage(req.user.tenantId, fromDate, toDate);
  }

  private range(from?: string, to?: string): [Date, Date] {
    const toDate = to ? new Date(to) : new Date();
    const fromDate = from
      ? new Date(from)
      : new Date(toDate.getTime() - 30 * 86_400_000);
    const maxRangeMs = 366 * 86_400_000;
    if (
      Number.isNaN(fromDate.getTime()) ||
      Number.isNaN(toDate.getTime()) ||
      fromDate >= toDate ||
      toDate.getTime() - fromDate.getTime() > maxRangeMs
    ) {
      throw new BadRequestException({
        code: 'INVALID_REPORT_RANGE',
        message:
          'O intervalo do relatório deve ser válido, crescente e de no máximo 366 dias.',
      });
    }
    return [fromDate, toDate];
  }
}
