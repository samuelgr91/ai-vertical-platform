import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import { StudentProfilesService } from './student-profiles.service';

@Controller('student-profiles')
export class StudentProfilesController {
  constructor(private readonly svc: StudentProfilesService) {}

  @Get('contact/:contactId')
  findByContact(@CurrentUser() user: JwtPayload, @Param('contactId') contactId: string) {
    return this.svc.findByContact(user.tenantId, contactId);
  }

  @Post()
  create(@CurrentUser() user: JwtPayload, @Body() body: { contactId: string }) {
    return this.svc.create(user.tenantId, body.contactId);
  }

  @Patch('contact/:contactId')
  update(
    @CurrentUser() user: JwtPayload,
    @Param('contactId') contactId: string,
    @Body() body: { cefrLevel?: string; weaknesses?: string[]; learningGoals?: string[] },
  ) {
    return this.svc.update(user.tenantId, contactId, body);
  }

  @Post('contact/:contactId/session')
  recordSession(
    @CurrentUser() user: JwtPayload,
    @Param('contactId') contactId: string,
    @Body() body: { sessionNotes?: string; minutesSpent?: number },
  ) {
    return this.svc.recordSession(user.tenantId, contactId, body);
  }
}
