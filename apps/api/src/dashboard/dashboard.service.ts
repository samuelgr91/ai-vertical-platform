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
    const firstOfMonth = new Date(
      new Date().getFullYear(),
      new Date().getMonth(),
      1,
    );

    const [
      contacts,
      openCases,
      documentsIndexed,
      conversations24h,
      pendingApprovals,
      noShowEvents,
      totalPastEvents,
      agentRunsMonth,
      recentRuns,
    ] = await Promise.all([
      this.prisma.contact.count({ where: { tenantId } }),
      this.prisma.caseRecord.count({ where: { tenantId, status: 'open' } }),
      this.prisma.document.count({
        where: { tenantId, status: DocumentStatus.PROCESSED },
      }),
      this.prisma.conversation.count({
        where: { tenantId, createdAt: { gte: yesterday } },
      }),
      this.prisma.approval.count({
        where: { tenantId, status: ApprovalStatus.PENDING },
      }),
      this.prisma.event.count({ where: { tenantId, status: 'no_show' } }),
      this.prisma.event.count({
        where: { tenantId, startsAt: { lte: new Date() } },
      }),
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

    const totalTokens = agentRunsMonth.reduce(
      (sum, r) => sum + (r.tokensUsed ?? 0),
      0,
    );
    const aiCostUsd = totalTokens * COST_PER_TOKEN;

    const completedRuns = recentRuns.filter(
      (r) => r.status === 'completed',
    ).length;
    const successRate =
      recentRuns.length > 0 ? completedRuns / recentRuns.length : null;

    const latencies = recentRuns
      .filter((r) => r.latencyMs !== null)
      .map((r) => r.latencyMs!);
    const avgLatencyMs =
      latencies.length > 0
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : 0;

    const noShowRate =
      totalPastEvents > 0
        ? Math.round((noShowEvents / totalPastEvents) * 100) / 100
        : 0;

    return {
      contacts,
      openCases,
      documentsIndexed,
      conversations24h,
      pendingApprovals,
      noShowRate,
      aiCostUsd: Math.round(aiCostUsd * 100) / 100,
      avgLatencyMs,
      successRate:
        successRate === null ? null : Math.round(successRate * 100) / 100,
    };
  }

  async getCharts(tenantId: string) {
    const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000);
    const days = this.buildDayLabels(7);

    const [conversations, agentRuns, caseGroups] = await Promise.all([
      this.prisma.conversation.findMany({
        where: { tenantId, createdAt: { gte: sevenDaysAgo } },
        select: { createdAt: true },
      }),
      this.prisma.agentRun.findMany({
        where: { agent: { tenantId }, createdAt: { gte: sevenDaysAgo } },
        select: { createdAt: true, status: true },
      }),
      this.prisma.caseRecord.groupBy({
        by: ['status'],
        where: { tenantId },
        _count: { status: true },
      }),
    ]);

    const statusLabel: Record<string, string> = {
      open: 'Aberto',
      in_progress: 'Em andamento',
      waiting: 'Aguardando',
      closed: 'Concluído',
    };

    return {
      conversationsByDay: days.map(({ date, label }) => ({
        day: label,
        conversas: this.countInDay(conversations, date),
      })),
      agentRunsByDay: days.map(({ date, label }) => ({
        day: label,
        concluídos: this.countInDayByStatus(agentRuns, date, 'completed'),
        pendentes: this.countInDayByStatus(
          agentRuns,
          date,
          'awaiting_approval',
        ),
        falhos: this.countInDayByStatus(agentRuns, date, 'failed'),
      })),
      casesByStatus: caseGroups.map((g) => ({
        status: statusLabel[g.status] ?? g.status,
        total: g._count.status,
      })),
    };
  }

  private buildDayLabels(n: number) {
    return Array.from({ length: n }, (_, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (n - 1 - i));
      d.setHours(0, 0, 0, 0);
      return {
        date: new Date(d),
        label: d.toLocaleDateString('pt-BR', {
          day: '2-digit',
          month: 'short',
        }),
      };
    });
  }

  private countInDay(items: { createdAt: Date }[], day: Date) {
    const next = new Date(day);
    next.setDate(next.getDate() + 1);
    return items.filter((i) => i.createdAt >= day && i.createdAt < next).length;
  }

  private countInDayByStatus(
    items: { createdAt: Date; status: string }[],
    day: Date,
    status: string,
  ) {
    const next = new Date(day);
    next.setDate(next.getDate() + 1);
    return items.filter(
      (i) => i.status === status && i.createdAt >= day && i.createdAt < next,
    ).length;
  }

  async getActivity(tenantId: string) {
    const limit = 10;

    const [docs, approvals, conversations, cases] = await Promise.all([
      this.prisma.document.findMany({
        where: { tenantId },
        orderBy: { updatedAt: 'desc' },
        take: limit,
        select: {
          id: true,
          title: true,
          status: true,
          updatedAt: true,
          _count: { select: { chunks: true } },
        },
      }),
      this.prisma.approval.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          requestedBy: true,
          reason: true,
          status: true,
          createdAt: true,
        },
      }),
      this.prisma.conversation.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          channel: true,
          createdAt: true,
          _count: { select: { messages: true } },
        },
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
        title:
          d.status === 'PROCESSED'
            ? 'Documento indexado'
            : 'Documento carregado',
        description: `${d.title} — ${d._count.chunks} chunks`,
        timestamp: d.updatedAt.toISOString(),
      })),
      ...approvals.map((a) => ({
        id: `ap-${a.id}`,
        kind: 'approval' as const,
        title:
          a.status === 'PENDING'
            ? 'Aprovação solicitada'
            : `Aprovação ${a.status === 'APPROVED' ? 'aprovada' : 'rejeitada'}`,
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
      .sort(
        (a, b) =>
          new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
      )
      .slice(0, 20);
  }
}
