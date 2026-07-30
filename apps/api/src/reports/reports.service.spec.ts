import type { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from './reports.service';

describe('ReportsService', () => {
  it('does not report 100% success when the selected period has no runs', async () => {
    const prisma = {
      contact: { count: jest.fn().mockResolvedValue(0) },
      caseRecord: { count: jest.fn().mockResolvedValue(0) },
      conversation: { count: jest.fn().mockResolvedValue(0) },
      document: { count: jest.fn().mockResolvedValue(0) },
      agentRun: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const result = await new ReportsService(prisma).getSummary(
      'tenant-1',
      new Date('2026-07-01T00:00:00.000Z'),
      new Date('2026-07-31T00:00:00.000Z'),
    );

    expect(result.successRate).toBeNull();
  });

  it('loads all agent usage in two bounded queries instead of N+1', async () => {
    const prisma = {
      agent: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'agent-1', name: 'Recepção', agentType: 'healthcare' },
          { id: 'agent-2', name: 'Agenda', agentType: 'healthcare' },
        ]),
      },
      agentRun: {
        findMany: jest.fn().mockResolvedValue([
          {
            agentId: 'agent-1',
            status: 'completed',
            tokensUsed: 1_000,
            latencyMs: 100,
          },
          {
            agentId: 'agent-1',
            status: 'failed',
            tokensUsed: 500,
            latencyMs: 300,
          },
        ]),
      },
    } as unknown as PrismaService;
    const service = new ReportsService(prisma);

    const result = await service.getAiUsage(
      'tenant-1',
      new Date('2026-07-01T00:00:00.000Z'),
      new Date('2026-07-31T00:00:00.000Z'),
    );

    expect(
      (prisma as unknown as { agent: { findMany: jest.Mock } }).agent.findMany,
    ).toHaveBeenCalledTimes(1);
    expect(
      (prisma as unknown as { agentRun: { findMany: jest.Mock } }).agentRun
        .findMany,
    ).toHaveBeenCalledTimes(1);
    expect(result).toEqual([
      expect.objectContaining({
        agentId: 'agent-1',
        totalRuns: 2,
        completed: 1,
        failed: 1,
        avgLatencyMs: 200,
      }),
      expect.objectContaining({
        agentId: 'agent-2',
        totalRuns: 0,
        completed: 0,
        failed: 0,
        successRate: null,
        avgLatencyMs: null,
      }),
    ]);
  });
});
