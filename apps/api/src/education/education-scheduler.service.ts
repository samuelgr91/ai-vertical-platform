import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { MessageSenderType } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import type { TenantMeta, WhatsAppConfig } from '../tenants/tenants.service';

// 9:00 BRT = 12:00 UTC
const DAILY_REMINDER_CRON = '0 12 * * *';
// Sunday 18:00 BRT = Sunday 21:00 UTC
const WEEKLY_REPORT_CRON = '0 21 * * 0';
// Session window: 23h (safely inside Meta's 24h free window)
const SESSION_WINDOW_MS = 23 * 60 * 60 * 1000;

@Injectable()
export class EducationSchedulerService {
  private readonly logger = new Logger(EducationSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly httpService: HttpService,
    private readonly config: ConfigService,
  ) {}

  @Cron(DAILY_REMINDER_CRON)
  async sendDailyReminders(): Promise<void> {
    const tenants = await this._educationTenantsWithReminders();
    if (!tenants.length) return;

    this.logger.log(`[DailyReminder] Checking ${tenants.length} tenant(s)`);
    let sent = 0;

    for (const tenant of tenants) {
      const waConfig = tenant.waConfig;
      const contacts = await this._activeContacts(tenant.id);
      for (const { phone, name } of contacts) {
        const firstName = name?.split(' ')[0] ?? 'aluno';
        const text =
          `🎯 *Treino de inglês do dia!*\n` +
          `Oi, ${firstName}! Que tal praticar um pouquinho agora?\n` +
          `Me manda qualquer coisa em inglês — uma frase, uma pergunta, ou só um "hello!" 😊`;
        await this._send(waConfig, phone, text);
        sent++;
      }
    }

    this.logger.log(`[DailyReminder] Sent ${sent} reminder(s)`);
  }

  @Cron(WEEKLY_REPORT_CRON)
  async sendWeeklyProgressReports(): Promise<void> {
    const tenants = await this._educationTenantsWithReminders();
    if (!tenants.length) return;

    this.logger.log(`[WeeklyReport] Checking ${tenants.length} tenant(s)`);
    let sent = 0;

    for (const tenant of tenants) {
      const waConfig = tenant.waConfig;
      const contacts = await this._activeContacts(tenant.id);
      for (const { contactId, phone, name } of contacts) {
        const profile = await this.prisma.studentProfile.findFirst({
          where: { contactId, tenantId: tenant.id },
          select: { cefrLevel: true, sessionsCount: true, totalMinutes: true },
        });

        const firstName = name?.split(' ')[0] ?? 'aluno';
        const level = profile?.cefrLevel ?? 'A1';
        const sessions = profile?.sessionsCount ?? 0;
        const minutes = profile?.totalMinutes ?? 0;

        const text =
          `📊 *Seu progresso semanal!*\n` +
          `Oi, ${firstName}! Aqui está um resumo da sua semana:\n\n` +
          `• Sessões realizadas: *${sessions}*\n` +
          `• Minutos praticados: *${minutes}*\n` +
          `• Nível atual: *${level}*\n\n` +
          `Continue assim! Que tal praticarmos agora? 💪`;

        await this._send(waConfig, phone, text);
        sent++;
      }
    }

    this.logger.log(`[WeeklyReport] Sent ${sent} report(s)`);
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  private async _educationTenantsWithReminders() {
    const tenants = await this.prisma.tenant.findMany({
      where: { vertical: 'EDUCATION' },
      select: { id: true, metadata: true },
    });

    return tenants.flatMap((t) => {
      const meta = (t.metadata ?? {}) as TenantMeta;
      const wa = meta.whatsappConfig;
      if (!wa?.enabled || !wa.phoneNumberId || !wa.apiToken) return [];
      if (!wa.remindersEnabled) return []; // feature flag
      return [{ id: t.id, waConfig: wa }];
    });
  }

  private async _activeContacts(tenantId: string) {
    const cutoff = new Date(Date.now() - SESSION_WINDOW_MS);

    const rows = await this.prisma.message.findMany({
      where: {
        senderType: MessageSenderType.CONTACT,
        createdAt: { gte: cutoff },
        conversation: {
          tenantId,
          channel: 'WHATSAPP',
          status: 'open',
        },
      },
      select: {
        conversation: {
          select: {
            contactId: true,
            contact: { select: { phone: true, name: true } },
          },
        },
      },
      distinct: ['conversationId'],
    });

    // Deduplicate by contactId
    const seen = new Set<string>();
    const result: { contactId: string; phone: string; name: string | null }[] = [];
    for (const r of rows) {
      const conv = r.conversation;
      const contact = conv?.contact;
      if (!contact?.phone || !conv?.contactId) continue;
      const cid = conv.contactId;
      if (!seen.has(cid)) {
        seen.add(cid);
        result.push({ contactId: cid, phone: contact.phone, name: contact.name });
      }
    }
    return result;
  }

  private async _send(wa: WhatsAppConfig, to: string, text: string): Promise<void> {
    try {
      await this.httpService.axiosRef.post(
        `https://graph.facebook.com/v19.0/${wa.phoneNumberId}/messages`,
        { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } },
        {
          headers: { Authorization: `Bearer ${wa.apiToken}`, 'Content-Type': 'application/json' },
          timeout: 10_000,
        },
      );
    } catch (err: unknown) {
      this.logger.warn(`[Scheduler] WhatsApp send failed to ${to}: ${String(err)}`);
    }
  }
}
