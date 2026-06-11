import {
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  Request,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { AgentSlug, Plan } from '../generated/prisma/enums';
import { PlansService } from './plans.service';

interface AuthRequest {
  user: { sub: string; tenantId: string };
}

function getPlanHierarchy(plan: Plan): Plan[] {
  if (plan === Plan.ENTERPRISE) return [Plan.SOLO, Plan.CLINIC, Plan.ENTERPRISE];
  if (plan === Plan.CLINIC) return [Plan.SOLO, Plan.CLINIC];
  return [Plan.SOLO];
}

@ApiTags('Plans')
@ApiBearerAuth()
@Controller('plans')
export class PlansController {
  constructor(private readonly plansService: PlansService) {}

  @Get('templates')
  @Public()
  getTemplates(@Query('vertical') vertical?: string) {
    return this.plansService.getAvailableTemplates(vertical);
  }

  @Get('my-agents')
  getMyAgents(@Request() req: AuthRequest) {
    return this.plansService.getMyAgents(req.user.tenantId);
  }

  @Post('activate/:slug')
  async activateBySlug(@Param('slug') slug: string, @Request() req: AuthRequest) {
    const tenant = await this.plansService.prisma.tenant.findUnique({
      where: { id: req.user.tenantId },
    });
    if (!tenant) throw new NotFoundException('Tenant não encontrado');

    const template = await this.plansService.prisma.agentTemplate.findUnique({
      where: { slug: slug as AgentSlug },
    });
    if (!template) throw new NotFoundException('Template não encontrado');

    const allowed = getPlanHierarchy(tenant.plan as Plan);
    if (!allowed.includes(template.requiredPlan as Plan)) {
      throw new ForbiddenException(
        `Requer plano ${template.requiredPlan}. Seu plano: ${tenant.plan}`,
      );
    }

    await this.plansService.activatePlanAgents(req.user.tenantId, tenant.plan as Plan);
    return { message: 'Agente ativado com sucesso.' };
  }
}
