import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { AiServiceService } from '../ai-service/ai-service.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ApprovalStatus, TenantVertical } from '../generated/prisma/enums';
import { CreateAgentDto } from './dto/create-agent.dto';
import * as uuid from 'node:crypto';

const YESTERDAY = () => new Date(Date.now() - 86_400_000);

type AgentWithRuns = {
  id: string;
  name: string;
  agentType: string;
  status: string;
  vertical: TenantVertical;
  instructions: string | null;
  allowedTools: unknown;
  forbiddenActions: unknown;
  approvalRules: unknown;
  runs: { status: string }[];
};

@Injectable()
export class AgentsService {
  private readonly logger = new Logger(AgentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly aiService: AiServiceService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async list(tenantId: string) {
    const yesterday = YESTERDAY();
    const agents = await this.prisma.agent.findMany({
      where: { tenantId },
      include: {
        runs: {
          where: { createdAt: { gte: yesterday } },
          select: { status: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    return agents.map((a) => this.toResponse(a));
  }

  async findOne(tenantId: string, id: string) {
    const agent = await this.prisma.agent.findFirst({
      where: { id, tenantId },
      include: { runs: { where: { createdAt: { gte: YESTERDAY() } }, select: { status: true } } },
    });
    if (!agent) throw new NotFoundException('Agente não encontrado');
    return this.toResponse(agent);
  }

  async create(tenantId: string, dto: CreateAgentDto) {
    const agent = await this.prisma.agent.create({
      data: {
        tenantId,
        name: dto.name,
        agentType: dto.agentType,
        vertical: dto.vertical ?? TenantVertical.GENERIC,
        instructions: dto.instructions,
        allowedTools: dto.allowedTools ?? [],
        forbiddenActions: dto.forbiddenActions ?? [],
        approvalRules: {
          always_require: dto.approvalRequired ?? false,
          description: dto.description ?? '',
        },
        status: 'active',
      },
      include: {
        runs: { where: { createdAt: { gte: YESTERDAY() } }, select: { status: true } },
      },
    });
    return this.toResponse(agent);
  }

  async update(tenantId: string, id: string, patch: Partial<CreateAgentDto> & { status?: string }) {
    await this.findOne(tenantId, id);
    const agent = await this.prisma.agent.update({
      where: { id },
      data: {
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.status !== undefined && { status: patch.status }),
        ...(patch.instructions !== undefined && { instructions: patch.instructions }),
        ...(patch.allowedTools !== undefined && { allowedTools: patch.allowedTools }),
        ...(patch.forbiddenActions !== undefined && { forbiddenActions: patch.forbiddenActions }),
        ...(patch.approvalRequired !== undefined && {
          approvalRules: {
            always_require: patch.approvalRequired,
            description: patch.description ?? '',
          } satisfies Record<string, unknown>,
        }),
      },
      include: { runs: { where: { createdAt: { gte: YESTERDAY() } }, select: { status: true } } },
    });
    return this.toResponse(agent);
  }

  async listRuns(tenantId: string, agentId?: string) {
    const runs = await this.prisma.agentRun.findMany({
      where: {
        agent: { tenantId },
        ...(agentId ? { agentId } : {}),
      },
      include: { agent: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return runs.map((r) => ({
      id: r.id,
      agentId: r.agentId,
      agentName: r.agent.name,
      status: r.status,
      input: ((r.input as Record<string, string>) ?? {}).query ?? '',
      output: ((r.output as Record<string, string>) ?? {}).answer ?? null,
      tokensUsed: r.tokensUsed ?? null,
      latencyMs: r.latencyMs ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async triggerRun(
    tenantId: string,
    agentId: string,
    input: string,
    conversationId?: string,
  ) {
    const agentRecord = await this.prisma.agent.findFirst({ where: { id: agentId, tenantId } });
    if (!agentRecord) throw new NotFoundException('Agente não encontrado');
    if (agentRecord.status !== 'active') throw new NotFoundException('Agente não está ativo');

    const agentRunId = uuid.randomUUID();
    const agentRun = await this.prisma.agentRun.create({
      data: {
        id: agentRunId,
        agentId,
        conversationId,
        input: { query: input },
        status: 'running',
      },
    });

    const allowedTools = (agentRecord.allowedTools as string[]) ?? [];
    const approvalRules = agentRecord.approvalRules as Record<string, unknown> | null;

    const t0 = Date.now();
    let aiResult;
    try {
      aiResult = await this.aiService.runAgent(
        agentRunId,
        agentRecord.id,
        tenantId,
        conversationId ?? null,
        input,
        agentRecord.instructions ?? undefined,
        allowedTools,
        approvalRules ?? undefined,
      );
    } catch (err: unknown) {
      await this.prisma.agentRun.update({
        where: { id: agentRun.id },
        data: { status: 'failed', output: { error: String(err) }, latencyMs: Date.now() - t0 },
      });
      throw err;
    }

    // Record tool calls — cast to satisfy Prisma Json type
    for (const tc of aiResult.tool_calls) {
      await this.prisma.toolCall.create({
        data: {
          agentRunId: agentRun.id,
          toolName: tc.tool_name,
          input: tc.input as Record<string, string>,
          output: { result: tc.output } as Record<string, string>,
          status: tc.status,
        },
      });
    }

    // Update run record
    await this.prisma.agentRun.update({
      where: { id: agentRun.id },
      data: {
        output: { answer: aiResult.output },
        status: aiResult.requires_approval ? 'awaiting_approval' : 'completed',
        model: aiResult.model,
        tokensUsed: aiResult.tokens_used,
        latencyMs: Date.now() - t0,
      },
    });

    // Create approval record if agent flagged it
    if (aiResult.requires_approval) {
      await this.prisma.approval.create({
        data: {
          tenantId,
          agentRunId: agentRun.id,
          requestedBy: agentRecord.name,
          status: ApprovalStatus.PENDING,
          reason: 'Resposta requer revisão humana antes do envio.',
          metadata: {
            agentName: agentRecord.name,
            preview: aiResult.output,
            conversationId: conversationId ?? null,
          },
        },
      });
      await this.notificationsService.create(
        tenantId,
        'approval_requested',
        'Aprovação solicitada',
        `Agente ${agentRecord.name} requer revisão humana antes do envio.`,
        { agentRunId: agentRun.id, agentName: agentRecord.name },
      );
    } else {
      await this.notificationsService.create(
        tenantId,
        'agent_completed',
        'Agente concluiu',
        `${agentRecord.name} finalizou a execução com sucesso.`,
        { agentRunId: agentRun.id, agentName: agentRecord.name },
      );
    }

    return {
      agentRunId: agentRun.id,
      output: aiResult.output,
      toolCalls: aiResult.tool_calls.length,
      requiresApproval: aiResult.requires_approval,
      tokensUsed: aiResult.tokens_used,
    };
  }

  async streamRun(
    tenantId: string,
    agentId: string,
    input: string,
    conversationId: string | undefined,
    res: Response,
  ) {
    const agentRecord = await this.prisma.agent.findFirst({ where: { id: agentId, tenantId } });
    if (!agentRecord) throw new NotFoundException('Agente não encontrado');
    if (agentRecord.status !== 'active') throw new NotFoundException('Agente não está ativo');

    const agentRunId = uuid.randomUUID();
    await this.prisma.agentRun.create({
      data: { id: agentRunId, agentId, conversationId, input: { query: input }, status: 'running' },
    });

    const allowedTools = (agentRecord.allowedTools as string[]) ?? [];
    const approvalRules = agentRecord.approvalRules as Record<string, unknown> | null;

    const payload = {
      agent_run_id: agentRunId,
      agent_id: agentRecord.id,
      tenant_id: tenantId,
      conversation_id: conversationId ?? null,
      input,
      instructions: agentRecord.instructions ?? null,
      allowed_tools: allowedTools,
      approval_rules: approvalRules ?? null,
      model: 'gpt-4o-mini',
    };

    try {
      const aiStream = await this.aiService.streamAgentRun(payload);
      aiStream.data.pipe(res);

      aiStream.data.on('end', async () => {
        await this.prisma.agentRun.update({
          where: { id: agentRunId },
          data: { status: 'completed' },
        });
      });
    } catch (err: unknown) {
      await this.prisma.agentRun.update({
        where: { id: agentRunId },
        data: { status: 'failed', output: { error: String(err) } },
      });
      res.end();
    }
  }

  private toResponse(agent: AgentWithRuns) {
    const rules = agent.approvalRules as Record<string, unknown> | null;
    const tools = (agent.allowedTools as string[]) ?? [];
    const forbidden = (agent.forbiddenActions as string[]) ?? [];
    const runs24h = agent.runs.length;
    const completed = agent.runs.filter((r) => r.status === 'completed').length;
    const successRate = runs24h > 0 ? completed / runs24h : 1;

    return {
      id: agent.id,
      name: agent.name,
      type: agent.agentType,
      status: agent.status as 'active' | 'paused' | 'draft',
      vertical: agent.vertical.toLowerCase(),
      description: (rules?.description as string) ?? (agent.instructions?.slice(0, 100) ?? ''),
      allowedTools: tools,
      forbiddenActions: forbidden,
      approvalRequired: Boolean(rules?.always_require),
      runs24h,
      successRate,
    };
  }
}
