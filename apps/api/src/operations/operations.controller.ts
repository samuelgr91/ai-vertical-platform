import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import {
  OperationsEventsQueryDto,
  OperationsRangeQueryDto,
} from './dto/operations-query.dto';
import { OperationsService } from './operations.service';

@ApiTags('Operations')
@ApiBearerAuth()
@Controller('operations')
export class OperationsController {
  constructor(private readonly operations: OperationsService) {}

  @Get('overview')
  overview(
    @CurrentUser() user: JwtPayload,
    @Query() query: OperationsRangeQueryDto,
  ) {
    return this.operations.overview(user.tenantId, query);
  }

  @Get('events')
  events(
    @CurrentUser() user: JwtPayload,
    @Query() query: OperationsEventsQueryDto,
  ) {
    return this.operations.events(user.tenantId, query);
  }
}
