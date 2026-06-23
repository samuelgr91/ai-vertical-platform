import { Body, Controller, Get, Patch, Request } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { TenantsService } from './tenants.service';

@ApiTags('Tenants')
@ApiBearerAuth()
@Controller()
export class TenantsController {
  constructor(private readonly tenantsService: TenantsService) {}

  @Get('tenants')
  findAll() {
    return this.tenantsService.findAll();
  }

  @Get('tenant/settings')
  getSettings(@Request() req: { user: { tenantId: string } }) {
    return this.tenantsService.getSettings(req.user.tenantId);
  }

  @Patch('tenant/settings')
  updateSettings(
    @Body() body: Record<string, unknown>,
    @Request() req: { user: { tenantId: string } },
  ) {
    return this.tenantsService.updateSettings(req.user.tenantId, body);
  }

  @Get('vertical-packs')
  listPacks() {
    return this.tenantsService.listVerticalPacks();
  }

  @Get('clinic-info')
  getClinicInfo(@Request() req: { user: { tenantId: string } }) {
    return this.tenantsService.getClinicInfo(req.user.tenantId);
  }
}
