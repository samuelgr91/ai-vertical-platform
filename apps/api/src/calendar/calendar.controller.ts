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
import { CalendarOAuthStateService } from './calendar-oauth-state.service';

@ApiTags('Calendar')
@Controller('calendar')
export class CalendarController {
  private readonly logger = new Logger(CalendarController.name);

  constructor(
    private readonly calendarService: CalendarService,
    private readonly googleCalendarService: GoogleCalendarService,
    private readonly oauthStates: CalendarOAuthStateService,
    private readonly config: ConfigService,
  ) {}

  private get frontendUrl() {
    return this.config.get<string>('FRONTEND_URL', 'http://localhost:8080');
  }

  // ── Tenant-level OAuth ────────────────────────────────────────────────────

  @Get('google/connect-url')
  async googleConnect(@CurrentUser() user: JwtPayload) {
    const state = await this.oauthStates.create({ tenantId: user.tenantId });
    return { url: this.googleCalendarService.getAuthUrl(state) };
  }

  // ── Professional-level OAuth ──────────────────────────────────────────────

  /** Start OAuth for a specific professional (allows different Google accounts per doctor) */
  @Get('google/connect-url/professional/:professionalId')
  async googleConnectProfessional(
    @CurrentUser() user: JwtPayload,
    @Param('professionalId') professionalId: string,
  ) {
    const state = await this.oauthStates.create({
      tenantId: user.tenantId,
      professionalId,
    });
    return { url: this.googleCalendarService.getAuthUrl(state) };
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
      const state = await this.oauthStates.validate(stateRaw);
      const tokens = await this.googleCalendarService.exchangeCode(code);
      const email = await this.googleCalendarService.getConnectedEmail(
        tokens.accessToken,
        tokens.refreshToken,
      );

      await this.oauthStates.consume(stateRaw);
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
          email,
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
  async professionalStatus(
    @CurrentUser() user: JwtPayload,
    @Param('professionalId') professionalId: string,
  ) {
    return this.calendarService.getProfessionalCalendarStatus(
      user.tenantId,
      professionalId,
    );
  }

  /** Lista calendários disponíveis na conta Google do profissional */
  @Get('google/professional/:professionalId/calendars')
  async professionalCalendars(
    @CurrentUser() user: JwtPayload,
    @Param('professionalId') professionalId: string,
  ) {
    return this.calendarService.listGoogleCalendarsForProfessional(
      user.tenantId,
      professionalId,
    );
  }

  /** Seleciona o calendário ativo do profissional */
  @Get('google/professional/:professionalId/select')
  async selectProfessionalCalendar(
    @CurrentUser() user: JwtPayload,
    @Param('professionalId') professionalId: string,
    @Query('calendarId') calendarId: string,
    @Query('calendarName') calendarName: string,
  ) {
    await this.calendarService.setGoogleCalendarForProfessional(
      user.tenantId,
      professionalId,
      calendarId,
      calendarName,
    );
    return { ok: true };
  }

  /** Desconecta Google Calendar do profissional */
  @Delete('google/professional/:professionalId/disconnect')
  async disconnectProfessional(
    @CurrentUser() user: JwtPayload,
    @Param('professionalId') professionalId: string,
  ) {
    await this.calendarService.disconnectProfessionalGoogle(
      user.tenantId,
      professionalId,
    );
    return { ok: true };
  }
}
