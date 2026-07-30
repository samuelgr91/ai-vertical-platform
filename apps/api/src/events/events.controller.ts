import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import { CreateEventDto } from './dto/create-event.dto';
import {
  ReserveRescheduleDto,
  SettleRescheduleDto,
} from './dto/reschedule-event.dto';
import { EventRescheduleService } from './event-reschedule.service';
import { EventsService } from './events.service';

@ApiTags('Events')
@ApiBearerAuth()
@Controller('events')
export class EventsController {
  constructor(
    private readonly eventsService: EventsService,
    private readonly reschedules: EventRescheduleService,
  ) {}

  @Get()
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('contactId') contactId?: string,
    @Query('professionalId') professionalId?: string,
    @Query('reconcile') reconcile?: string,
  ) {
    return this.eventsService.findAll(
      user.tenantId,
      from,
      to,
      contactId,
      professionalId,
      reconcile === 'true' || reconcile === '1',
    );
  }

  @Get('available-slots')
  getAvailableSlots(
    @CurrentUser() user: JwtPayload,
    @Query('date') date: string,
    @Query('professionalId') professionalId?: string,
    @Query('durationMins') durationMins?: string,
  ) {
    const UUID_RE =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (professionalId && !UUID_RE.test(professionalId)) {
      throw new BadRequestException(
        `professionalId must be a UUID, got: '${professionalId}'`,
      );
    }
    return this.eventsService.getAvailableSlots(
      user.tenantId,
      date,
      professionalId,
      durationMins ? parseInt(durationMins, 10) : 30,
    );
  }

  @Post('waitlist')
  addToWaitlist(
    @CurrentUser() user: JwtPayload,
    @Body()
    body: {
      contactId: string;
      professionalId?: string;
      type?: string;
      notes?: string;
    },
  ) {
    return this.eventsService.addToWaitlist(user.tenantId, body);
  }

  @Get(':id')
  findOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.eventsService.findOne(user.tenantId, id);
  }

  @Post()
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateEventDto) {
    return this.eventsService.create(user.tenantId, dto);
  }

  @Post('reserve')
  reserve(@CurrentUser() user: JwtPayload, @Body() dto: CreateEventDto) {
    return this.eventsService.reserve(user.tenantId, dto);
  }

  @Post(':id/confirm')
  confirmReservation(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.eventsService.confirmReservation(user.tenantId, id);
  }

  @Post(':id/release')
  releaseReservation(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.eventsService.releaseReservation(user.tenantId, id);
  }

  @Post(':id/reschedule-reservations')
  reserveReschedule(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: ReserveRescheduleDto,
  ) {
    return this.reschedules.reserve(user.tenantId, id, dto);
  }

  @Post(':id/reschedule-reservations/:rescheduleId/confirm')
  confirmReschedule(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Param('rescheduleId') rescheduleId: string,
    @Body() dto: SettleRescheduleDto,
  ) {
    return this.reschedules.confirm(user.tenantId, id, rescheduleId, dto);
  }

  @Post(':id/reschedule-reservations/:rescheduleId/release')
  releaseReschedule(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Param('rescheduleId') rescheduleId: string,
    @Body() dto: SettleRescheduleDto,
  ) {
    return this.reschedules.release(user.tenantId, id, rescheduleId, dto);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body()
    patch: {
      status?: string;
      title?: string;
      startsAt?: string;
      endsAt?: string;
    },
  ) {
    return this.eventsService.update(user.tenantId, id, patch);
  }

  @Delete(':id')
  remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.eventsService.remove(user.tenantId, id);
  }
}
