import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

const COST_PER_TOKEN = 0.0003 / 1000;

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async getSummary(tenantId: string, from: Date, to: Date) {
    const range = { gte: from, lte: to };

    const [contacts, cases, conversations, documents, agentRuns] =
      await Promise.all([
        this.prisma.contact.count({ where: { tenantId, createdAt: range } }),
        this.prisma.caseRecord.count({ where: { tenantId, createdAt: range } }),
        this.prisma.conversation.count({
          where: { tenantId, createdAt: range },
        }),
        this.prisma.document.count({ where: { tenantId, createdAt: range } }),
        this.prisma.agentRun.findMany({
          where: { agent: { tenantId }, createdAt: range },
          select: { status: true, tokensUsed: true },
        }),
      ]);

    const totalTokens = agentRuns.reduce((s, r) => s + (r.tokensUsed ?? 0), 0);
    const completedRuns = agentRuns.filter(
      (r) => r.status === 'completed',
    ).length;

    return {
      contacts,
      cases,
      conversations,
      documents,
      agentRuns: agentRuns.length,
      completedRuns,
      successRate:
        agentRuns.length > 0
          ? Math.round((completedRuns / agentRuns.length) * 100)
          : null,
      totalTokens,
      estimatedCostUsd: Math.round(totalTokens * COST_PER_TOKEN * 100) / 100,
    };
  }

  async getAiUsage(tenantId: string, from: Date, to: Date) {
    // Keep the query count constant as the number of agents grows. The old
    // implementation issued one AgentRun query per agent (N+1).
    const [agents, runs] = await Promise.all([
      this.prisma.agent.findMany({
        where: { tenantId },
        select: { id: true, name: true, agentType: true },
      }),
      this.prisma.agentRun.findMany({
        where: {
          agent: { tenantId },
          createdAt: { gte: from, lte: to },
        },
        select: {
          agentId: true,
          status: true,
          tokensUsed: true,
          latencyMs: true,
        },
      }),
    ]);
    const runsByAgent = new Map<string, typeof runs>();
    for (const run of runs) {
      const bucket = runsByAgent.get(run.agentId) ?? [];
      bucket.push(run);
      runsByAgent.set(run.agentId, bucket);
    }

    const rows = agents.map((agent) => {
      const agentRuns = runsByAgent.get(agent.id) ?? [];
      const totalRuns = agentRuns.length;
      const completed = agentRuns.filter(
        (r) => r.status === 'completed',
      ).length;
      const failed = agentRuns.filter((r) => r.status === 'failed').length;
      const awaiting = agentRuns.filter(
        (r) => r.status === 'awaiting_approval',
      ).length;
      const totalTokens = agentRuns.reduce(
        (s, r) => s + (r.tokensUsed ?? 0),
        0,
      );
      const latencies = agentRuns
        .map((r) => r.latencyMs)
        .filter((l): l is number => l !== null);
      const avgLatencyMs =
        latencies.length > 0
          ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
          : null;

      return {
        agentId: agent.id,
        agentName: agent.name,
        agentType: agent.agentType,
        totalRuns,
        completed,
        failed,
        awaiting,
        successRate:
          totalRuns > 0 ? Math.round((completed / totalRuns) * 100) : null,
        totalTokens,
        estimatedCostUsd: Math.round(totalTokens * COST_PER_TOKEN * 100) / 100,
        avgLatencyMs,
      };
    });

    return rows.sort((a, b) => b.totalRuns - a.totalRuns);
  }
}
