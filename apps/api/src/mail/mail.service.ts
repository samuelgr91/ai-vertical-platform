import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transporter: nodemailer.Transporter | null;
  private readonly from: string;

  constructor(configService: ConfigService) {
    const host = configService.get<string>('SMTP_HOST');
    const port = Number(configService.get<string>('SMTP_PORT') ?? 587);
    const user = configService.get<string>('SMTP_USER') ?? '';
    const pass = configService.get<string>('SMTP_PASS') ?? '';
    this.from = configService.get<string>('SMTP_FROM') ?? 'AI Vertical Platform <noreply@example.com>';

    if (!host) {
      this.logger.warn('MailService disabled: SMTP_HOST not configured');
      this.transporter = null;
    } else {
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
      });
      this.logger.log(`MailService ready (${host}:${port})`);
    }
  }

  async send(to: string, subject: string, html: string): Promise<void> {
    if (!this.transporter) {
      this.logger.warn(`Mail skipped (not configured): to=${to} subject="${subject}"`);
      return;
    }
    try {
      await this.transporter.sendMail({ from: this.from, to, subject, html });
      this.logger.log(`Mail sent: to=${to} subject="${subject}"`);
    } catch (err: unknown) {
      this.logger.warn(`Mail send failed: ${String(err)}`);
    }
  }

  async sendInvite(to: string, name: string, tenantName: string, tempPassword: string): Promise<void> {
    const html = `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto">
        <h2 style="color:#111">Você foi convidado para ${tenantName}</h2>
        <p>Olá, <strong>${name}</strong>!</p>
        <p>Sua conta na plataforma <strong>AI Vertical Platform</strong> foi criada. Use as credenciais abaixo para acessar:</p>
        <table style="border-collapse:collapse;width:100%;margin:16px 0">
          <tr>
            <td style="padding:8px 12px;background:#f5f5f5;border:1px solid #e0e0e0;font-weight:bold">E-mail</td>
            <td style="padding:8px 12px;border:1px solid #e0e0e0">${to}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;background:#f5f5f5;border:1px solid #e0e0e0;font-weight:bold">Senha temporária</td>
            <td style="padding:8px 12px;border:1px solid #e0e0e0;font-family:monospace">${tempPassword}</td>
          </tr>
        </table>
        <p style="color:#666;font-size:13px">Por segurança, troque sua senha no primeiro acesso.</p>
        <hr style="border:none;border-top:1px solid #e0e0e0;margin:24px 0">
        <p style="color:#999;font-size:11px">AI Vertical Platform — e-mail automático, não responda.</p>
      </div>
    `;
    await this.send(to, `Convite — ${tenantName}`, html);
  }
}
