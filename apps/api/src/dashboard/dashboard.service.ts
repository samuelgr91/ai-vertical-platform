import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ApprovalStatus, DocumentStatus } from '../generated/prisma/enums';

// gpt-4o-mini rough cost: ~$0.0003 / 1K tokens
const COST_PER_TOKEN = 0.0003 / 1000;

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getMetrics(tenantId: string) {
    const yesterday = new Date(Date.now() - 86_400_000);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000);
    const firstOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

    const [
      contacts,
      openCases,
      documentsIndexed,
      conversations24h,
      pendingApprovals,
      agentRunsMonth,
      recentRuns,
    ] = await Promise.all([
      this.prisma.contact.count({ where: { tenantId } }),
      this.prisma.caseRecord.count({ where: { tenantId, status: 'open' } }),
      this.prisma.document.count({ where: { tenantId, status: DocumentStatus.PROCESSED } }),
      this.prisma.conversation.count({ where: { tenantId, createdAt: { gte: yesterday } } }),
      this.prisma.approval.count({ where: { tenantId, status: ApprovalStatus.PENDING } }),
      // Cost: all AgentRuns for the tenant this month
      this.prisma.agentRun.findMany({
        where: {
          agent: { tenantId },
          createdAt: { gte: firstOfMonth },
          tokensUsed: { not: null },
        },
        select: { tokensUsed: true },
      }),
      // Success rate + latency: last 24h
      this.prisma.agentRun.findMany({
        where: {
          agent: { tenantId },
          createdAt: { gte: yesterday },
        },
        select: { status: true, latencyMs: true },
      }),
    ]);

    const totalTokens = agentRunsMonth.reduce((sum, r) => sum + (r.tokensUsed ?? 0), 0);
    const aiCostUsd = totalTokens * COST_PER_TOKEN;

    const completedRuns = recentRuns.filter((r) => r.status === 'completed').length;
    const successRate = recentRuns.length > 0 ? completedRuns / recentRuns.length : 1;

    const latencies = recentRuns.filter((r) => r.latencyMs !== null).map((r) => r.latencyMs!);
    const avgLatencyMs =
      latencies.length > 0
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : 0;

    return {
      contacts,
      openCases,
      documentsIndexed,
      conversations24h,
      pendingApprovals,
      aiCostUsd: Math.round(aiCostUsd * 100) / 100,
      avgLatencyMs,
      successRate: Math.round(successRate * 100) / 100,
    };
  }

  async getActivity(tenantId: string) {
    const limit = 10;

    const [docs, approvals, conversations, cases] = await Promise.all([
      this.prisma.document.findMany({
        where: { tenantId },
        orderBy: { updatedAt: 'desc' },
        take: limit,
        select: { id: true, title: true, status: true, updatedAt: true, _count: { select: { chunks: true } } },
      }),
      this.prisma.approval.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: { id: true, requestedBy: true, reason: true, status: true, createdAt: true },
      }),
      this.prisma.conversation.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: { id: true, channel: true, createdAt: true, _count: { select: { messages: true } } },
      }),
      this.prisma.caseRecord.findMany({
        where: { tenantId },
        orderBy: { updatedAt: 'desc' },
        take: limit,
        select: { id: true, title: true, status: true, updatedAt: true },
      }),
    ]);

    const events = [
      ...docs.map((d) => ({
        id: `doc-${d.id}`,
        kind: 'document' as const,
        title: d.status === 'PROCESSED' ? 'Documento indexado' : 'Documento carregado',
        description: `${d.title} — ${d._count.chunks} chunks`,
        timestamp: d.updatedAt.toISOString(),
      })),
      ...approvals.map((a) => ({
        id: `ap-${a.id}`,
        kind: 'approval' as const,
        title: a.status === 'PENDING' ? 'Aprovação solicitada' : `Aprovação ${a.status === 'APPROVED' ? 'aprovada' : 'rejeitada'}`,
        description: a.reason ?? `Agente ${a.requestedBy ?? ''}`,
        timestamp: a.createdAt.toISOString(),
      })),
      ...conversations.map((c) => ({
        id: `conv-${c.id}`,
        kind: 'message' as const,
        title: 'Conversa iniciada',
        description: `Via ${c.channel} — ${c._count.messages} mensagens`,
        timestamp: c.createdAt.toISOString(),
      })),
      ...cases.map((c) => ({
        id: `case-${c.id}`,
        kind: 'case' as const,
        title: 'Caso atualizado',
        description: `${c.title} — status: ${c.status}`,
        timestamp: c.updatedAt.toISOString(),
      })),
    ];

    return events
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 20);
  }
}
