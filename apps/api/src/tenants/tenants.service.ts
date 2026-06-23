import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Plan, TenantVertical } from '../generated/prisma/enums';
import { PlansService } from '../plans/plans.service';

interface WhatsAppConfig {
  enabled: boolean;
  phoneNumberId?: string;
  wabaId?: string;
  apiToken?: string;
  verifyToken?: string;
  remindersEnabled?: boolean; // session-only reminders (within 24h window)
  allowedPhones?: string[];   // whitelist — empty/absent means all numbers allowed
}

interface ClinicInfo {
  address?: {
    street?: string;
    neighborhood?: string;
    city?: string;
    state?: string;
    zip?: string;
    reference?: string;
  };
  phones?: { main?: string; whatsapp?: string };
  emails?: { general?: string; billing?: string };
  openingHours?: { weekdays?: string; saturday?: string; sunday?: string };
  acceptedInsurances?: string[];
  paymentMethods?: string[];
  parking?: string;
  accessibility?: string;
}

interface TenantMeta {
  toneOfVoice?: string;
  businessHours?: string;
  approvalThreshold?: 'low' | 'medium' | 'high';
  enabledChannels?: { whatsapp: boolean; email: boolean; calendar: boolean };
  whatsappConfig?: WhatsAppConfig;
  calendarProvider?: 'internal' | 'google';
  googleCalendar?: { calendarId?: string; calendarName?: string; accessToken?: string; refreshToken?: string; connectedAt?: string };
  clinicInfo?: ClinicInfo;
}

export type { WhatsAppConfig, TenantMeta, ClinicInfo };

const VERTICAL_PACKS = [
  {
    vertical: 'healthcare',
    label: 'Healthcare',
    description: 'Recepção, agenda, pré-consulta, documentação clínica e follow-up.',
    agents: ['Recepção', 'Pré-consulta', 'Follow-up', 'Compliance'],
    documentTypes: ['Anamnese', 'Protocolo', 'Termo', 'Exame', 'Orientação'],
    safetyRules: ['Não diagnosticar', 'Não prescrever', 'Não interpretar exame autonomamente', 'Aprovação humana para resposta clínica'],
  },
  {
    vertical: 'legal',
    label: 'Legal',
    description: 'Triagem jurídica, contratos, prazos e andamentos.',
    agents: ['Triagem', 'Contratos', 'Prazos', 'Compliance'],
    documentTypes: ['Procuração', 'Petição', 'Contrato', 'Parecer'],
    safetyRules: ['Não garantir resultado', 'Não inventar jurisprudência', 'Exigir revisão de advogado'],
  },
  {
    vertical: 'accounting',
    label: 'Accounting',
    description: 'Obrigações, documentos fiscais e calendário tributário.',
    agents: ['Atendimento', 'Obrigações', 'Documentos'],
    documentTypes: ['Nota', 'Guia', 'Relatório'],
    safetyRules: ['Não emitir parecer fiscal sem revisão', 'Não acessar dados sem permissão'],
  },
  {
    vertical: 'real_estate',
    label: 'Real Estate',
    description: 'Captação, visitas e documentação imobiliária.',
    agents: ['Atendimento', 'Agenda de visitas', 'Documentos'],
    documentTypes: ['Proposta', 'Contrato', 'Vistoria'],
    safetyRules: ['Não negociar valor sem aprovação', 'Não comprometer disponibilidade sem confirmar'],
  },
  {
    vertical: 'education',
    label: 'Education',
    description: 'Matrículas, comunicação com alunos/responsáveis e materiais.',
    agents: ['Atendimento', 'Matrículas', 'Acadêmico'],
    documentTypes: ['Matrícula', 'Boletim', 'Comunicado'],
    safetyRules: ['Proteger dados de menores', 'Não divulgar nota sem autorização'],
  },
];

@Injectable()
export class TenantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly plansService: PlansService,
  ) {}

  findAll() {
    return this.prisma.tenant.findMany({ orderBy: { createdAt: 'desc' } });
  }

  async create(data: { name: string; slug: string; vertical: string }) {
    const tenant = await this.prisma.tenant.create({
      data: {
        name: data.name,
        slug: data.slug,
        vertical: data.vertical as import('../generated/prisma/enums').TenantVertical,
        plan: Plan.SOLO,
      },
    });
    await this.plansService.activatePlanAgents(tenant.id, Plan.SOLO);
    return tenant;
  }

  async getSettings(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Tenant não encontrado');
    const meta = (tenant.metadata ?? {}) as TenantMeta;
    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      vertical: tenant.vertical.toLowerCase(),
      toneOfVoice: meta.toneOfVoice ?? '',
      businessHours: meta.businessHours ?? 'Seg–Sex 08:00–18:00',
      approvalThreshold: meta.approvalThreshold ?? 'medium',
      enabledChannels: meta.enabledChannels ?? { whatsapp: false, email: false, calendar: false },
      whatsappConfig: meta.whatsappConfig ?? { enabled: false, phoneNumberId: '', wabaId: '', apiToken: '', verifyToken: '' },
    };
  }

  async updateSettings(tenantId: string, patch: Partial<TenantMeta> & { name?: string; slug?: string; vertical?: string }) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Tenant não encontrado');
    const currentMeta = (tenant.metadata ?? {}) as TenantMeta;
    const newMeta: TenantMeta = {
      ...currentMeta,
      ...(patch.toneOfVoice !== undefined && { toneOfVoice: patch.toneOfVoice }),
      ...(patch.businessHours !== undefined && { businessHours: patch.businessHours }),
      ...(patch.approvalThreshold !== undefined && { approvalThreshold: patch.approvalThreshold }),
      ...(patch.enabledChannels !== undefined && { enabledChannels: patch.enabledChannels }),
      // Deep-merge so a partial patch (e.g. allowedPhones only) never wipes credentials
      ...(patch.whatsappConfig !== undefined && {
        whatsappConfig: { ...(currentMeta.whatsappConfig ?? {}), ...patch.whatsappConfig },
      }),
    };
    const updated = await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.slug !== undefined && { slug: patch.slug }),
        ...(patch.vertical !== undefined && { vertical: patch.vertical.toUpperCase() as TenantVertical }),
        // JSON.parse(JSON.stringify(...)) yields `any`, satisfying Prisma's InputJsonValue
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        metadata: JSON.parse(JSON.stringify(newMeta)),
      },
    });
    const meta = (updated.metadata ?? {}) as TenantMeta;
    return {
      id: updated.id,
      name: updated.name,
      slug: updated.slug,
      vertical: updated.vertical.toLowerCase(),
      toneOfVoice: meta.toneOfVoice ?? '',
      businessHours: meta.businessHours ?? 'Seg–Sex 08:00–18:00',
      approvalThreshold: meta.approvalThreshold ?? 'medium',
      enabledChannels: meta.enabledChannels ?? { whatsapp: false, email: false, calendar: false },
      whatsappConfig: meta.whatsappConfig ?? { enabled: false, phoneNumberId: '', wabaId: '', apiToken: '', verifyToken: '' },
    };
  }

  listVerticalPacks() {
    return VERTICAL_PACKS;
  }

  async getClinicInfo(tenantId: string): Promise<ClinicInfo & { tenantName: string }> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Tenant não encontrado');
    const meta = (tenant.metadata ?? {}) as TenantMeta;
    const info = meta.clinicInfo ?? {};
    return { tenantName: tenant.name, ...info };
  }
}
