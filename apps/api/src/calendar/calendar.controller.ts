import {
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import { safeErrorSummary } from '../common/security/safe-error';
import { CalendarService } from './calendar.service';
import { GoogleCalendarService } from './google-calendar.service';

@ApiTags('Calendar')
@Controller('calendar')
export class CalendarController {
  private readonly logger = new Logger(CalendarController.name);

  constructor(
    private readonly calendarService: CalendarService,
    private readonly googleCalendarService: GoogleCalendarService,
    private readonly config: ConfigService,
  ) {}

  private get frontendUrl() {
    return this.config.get<string>('FRONTEND_URL', 'http://localhost:8080');
  }

  // ── Tenant-level OAuth ────────────────────────────────────────────────────

  @Public()
  @Get('google/connect')
  googleConnect(@Query('tenantId') tenantId: string, @Res() res: Response) {
    const url = this.googleCalendarService.getAuthUrl({ tenantId });
    res.redirect(url);
  }

  // ── Professional-level OAuth ──────────────────────────────────────────────

  /** Start OAuth for a specific professional (allows different Google accounts per doctor) */
  @Public()
  @Get('google/connect/professional/:professionalId')
  googleConnectProfessional(
    @Query('tenantId') tenantId: string,
    @Param('professionalId') professionalId: string,
    @Res() res: Response,
  ) {
    const url = this.googleCalendarService.getAuthUrl({
      tenantId,
      professionalId,
    });
    res.redirect(url);
  }

  // ── Shared OAuth callback ─────────────────────────────────────────────────

  @Public()
  @Get('google/callback')
  async googleCallback(
    @Query('code') code: string,
    @Query('state') stateRaw: string,
    @Res() res: Response,
  ) {
    try {
      const state = this.googleCalendarService.parseState(stateRaw);
      const tokens = await this.googleCalendarService.exchangeCode(code);
      const email = await this.googleCalendarService.getConnectedEmail(
        tokens.accessToken,
        tokens.refreshToken,
      );

      if (state.professionalId) {
        await this.calendarService.saveGoogleTokensForProfessional(
          state.professionalId,
          { ...tokens, email },
        );
        res.redirect(
          `${this.frontendUrl}/settings/tenant?calendarConnected=prof&professionalId=${state.professionalId}`,
        );
      } else {
        await this.calendarService.saveGoogleTokens(state.tenantId, {
          ...tokens,
        });
        res.redirect(
          `${this.frontendUrl}/settings/tenant?calendarConnected=true`,
        );
      }
    } catch (err) {
      this.logger.error(
        `Google OAuth callback error: ${safeErrorSummary(err)}`,
      );
      res.redirect(`${this.frontendUrl}/settings/tenant?calendarError=true`);
    }
  }

  // ── Tenant-level calendar management ─────────────────────────────────────

  @Get('google/calendars')
  async listCalendars(@CurrentUser() user: JwtPayload) {
    return this.calendarService.listGoogleCalendars(user.tenantId);
  }

  @Get('google/select')
  async selectCalendar(
    @CurrentUser() user: JwtPayload,
    @Query('calendarId') calendarId: string,
    @Query('calendarName') calendarName: string,
  ) {
    await this.calendarService.setGoogleCalendar(
      user.tenantId,
      calendarId,
      calendarName,
    );
    return { ok: true };
  }

  @Delete('google/disconnect')
  async disconnect(@CurrentUser() user: JwtPayload) {
    await this.calendarService.disconnectGoogle(user.tenantId);
    return { ok: true };
  }

  @Get('status')
  async status(@CurrentUser() user: JwtPayload) {
    return this.calendarService.getStatus(user.tenantId);
  }

  @Get('provider')
  async setProvider(
    @CurrentUser() user: JwtPayload,
    @Query('provider') provider: 'internal' | 'google',
  ) {
    await this.calendarService.setProvider(user.tenantId, provider);
    return { ok: true };
  }

  // ── Professional-level calendar management ────────────────────────────────

  /** Status de conexão Google do profissional */
  @Get('google/professional/:professionalId/status')
  async professionalStatus(@Param('professionalId') professionalId: string) {
    return this.calendarService.getProfessionalCalendarStatus(professionalId);
  }

  /** Lista calendários disponíveis na conta Google do profissional */
  @Get('google/professional/:professionalId/calendars')
  async professionalCalendars(@Param('professionalId') professionalId: string) {
    return this.calendarService.listGoogleCalendarsForProfessional(
      professionalId,
    );
  }

  /** Seleciona o calendário ativo do profissional */
  @Get('google/professional/:professionalId/select')
  async selectProfessionalCalendar(
    @Param('professionalId') professionalId: string,
    @Query('calendarId') calendarId: string,
    @Query('calendarName') calendarName: string,
  ) {
    await this.calendarService.setGoogleCalendarForProfessional(
      professionalId,
      calendarId,
      calendarName,
    );
    return { ok: true };
  }

  /** Desconecta Google Calendar do profissional */
  @Delete('google/professional/:professionalId/disconnect')
  async disconnectProfessional(
    @Param('professionalId') professionalId: string,
  ) {
    await this.calendarService.disconnectProfessionalGoogle(professionalId);
    return { ok: true };
  }
}
