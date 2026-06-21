import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import { ProfessionalsService } from './professionals.service';

@ApiTags('Professionals')
@Controller('professionals')
export class ProfessionalsController {
  constructor(private readonly service: ProfessionalsService) {}

  @Get()
  findAll(@CurrentUser() user: JwtPayload, @Query('specialty') specialty?: string) {
    return this.service.findAll(user.tenantId, specialty);
  }

  @Get(':id')
  findOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.service.findOne(user.tenantId, id);
  }

  @Post()
  create(
    @CurrentUser() user: JwtPayload,
    @Body() dto: { name: string; email?: string; phone?: string; specialty?: string; crm?: string; bio?: string; workingHours?: unknown; slotDurationMins?: number },
  ) {
    return this.service.create(user.tenantId, dto);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: { name?: string; email?: string; phone?: string; specialty?: string; crm?: string; bio?: string; workingHours?: unknown; slotDurationMins?: number },
  ) {
    return this.service.update(user.tenantId, id, dto);
  }

  @Delete(':id')
  remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.service.remove(user.tenantId, id);
  }

  @Get(':id/slots')
  getSlots(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('date') date: string,
    @Query('durationMins') durationMins?: string,
  ) {
    return this.service.getSlots(user.tenantId, id, date, durationMins ? parseInt(durationMins) : 30);
  }

  @Get(':id/next-available')
  findNextAvailable(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('daysAhead') daysAhead?: string,
    @Query('startDate') startDate?: string,
  ) {
    return this.service.findNextAvailable(user.tenantId, id, daysAhead ? parseInt(daysAhead) : 14, 30, startDate);
  }
}
