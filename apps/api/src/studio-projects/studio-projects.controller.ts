import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import { StudioProjectsService } from './studio-projects.service';
import type { SaveStudioProjectDto } from './studio-projects.service';

@Controller('studio-projects')
export class StudioProjectsController {
  constructor(private readonly svc: StudioProjectsService) {}

  @Get()
  list(@CurrentUser() user: JwtPayload) {
    return this.svc.list(user.tenantId);
  }

  @Get(':id')
  findOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.svc.findOne(user.tenantId, id);
  }

  @Post()
  create(@CurrentUser() user: JwtPayload, @Body() body: SaveStudioProjectDto) {
    return this.svc.create(user.tenantId, body);
  }

  @Delete(':id')
  remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.svc.remove(user.tenantId, id);
  }
}
