import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Plan, TenantVertical } from '../generated/prisma/enums';

function getPlanHierarchy(plan: Plan): Plan[] {
  if (plan === Plan.ENTERPRISE) return [Plan.SOLO, Plan.CLINIC, Plan.ENTERPRISE];
  if (plan === Plan.CLINIC) return [Plan.SOLO, Plan.CLINIC];
  return [Plan.SOLO];
}

@Injectable()
export class PlansService {
  constructor(readonly prisma: PrismaService) {}

  async getAvailableTemplates(vertical?: string) {
    return this.prisma.agentTemplate.findMany({
      where: {
        isActive: true,
        ...(vertical ? { vertical: vertical as TenantVertical } : {}),
      },
      orderBy: [{ requiredPlan: 'asc' }, { name: 'asc' }],
    });
  }

  async getTemplatesForPlan(plan: Plan) {
    const allowedPlans = getPlanHierarchy(plan);
    return this.prisma.agentTemplate.findMany({
      where: { isActive: true, requiredPlan: { in: allowedPlans } },
      orderBy: { name: 'asc' },
    });
  }

  async getMyAgents(tenantId: string) {
    return this.prisma.tenantAgent.findMany({
      where: { tenantId },
      include: { template: true },
      orderBy: { activatedAt: 'asc' },
    });
  }

  async activatePlanAgents(tenantId: string, plan: Plan) {
    const templates = await this.getTemplatesForPlan(plan);
    for (const tpl of templates) {
      await this.prisma.tenantAgent.upsert({
        where: { tenantId_templateId: { tenantId, templateId: tpl.id } },
        create: { tenantId, templateId: tpl.id, isEnabled: true },
        update: { isEnabled: true },
      });
      const existing = await this.prisma.agent.findFirst({
        where: { tenantId, templateId: tpl.id },
      });
      if (!existing) {
        await this.prisma.agent.create({
          data: {
            tenantId,
            templateId: tpl.id,
            name: tpl.name,
            agentType: tpl.slug.toLowerCase(),
            vertical: tpl.vertical,
            instructions: tpl.systemPrompt,
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            allowedTools: tpl.toolsConfig ?? undefined,
            status: 'active',
          },
        });
      }
    }
  }

  async upgradePlan(tenantId: string, newPlan: Plan) {
    await this.prisma.tenant.update({ where: { id: tenantId }, data: { plan: newPlan } });
    await this.activatePlanAgents(tenantId, newPlan);
    return { plan: newPlan, message: 'Plano atualizado com sucesso.' };
  }
}
