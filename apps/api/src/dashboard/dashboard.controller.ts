import { Controller, Get, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { DashboardService } from './dashboard.service';

@ApiTags('Dashboard')
@ApiBearerAuth()
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get('metrics')
  getMetrics(@Request() req: { user: { tenantId: string } }) {
    return this.dashboardService.getMetrics(req.user.tenantId);
  }

  @Get('activity')
  getActivity(@Request() req: { user: { tenantId: string } }) {
    return this.dashboardService.getActivity(req.user.tenantId);
  }

  @Get('charts')
  getCharts(@Request() req: { user: { tenantId: string } }) {
    return this.dashboardService.getCharts(req.user.tenantId);
  }
}
