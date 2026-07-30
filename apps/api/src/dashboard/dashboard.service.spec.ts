import type { PrismaService } from '../prisma/prisma.service';
import { DashboardService } from './dashboard.service';

describe('DashboardService', () => {
  it('returns null instead of fabricating a 100% success rate with no runs', async () => {
    const prisma = {
      contact: { count: jest.fn().mockResolvedValue(0) },
      caseRecord: { count: jest.fn().mockResolvedValue(0) },
      document: { count: jest.fn().mockResolvedValue(0) },
      conversation: { count: jest.fn().mockResolvedValue(0) },
      approval: { count: jest.fn().mockResolvedValue(0) },
      event: { count: jest.fn().mockResolvedValue(0) },
      agentRun: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;

    const result = await new DashboardService(prisma).getMetrics('tenant-1');

    expect(result).toMatchObject({
      successRate: null,
      avgLatencyMs: 0,
      aiCostUsd: 0,
      noShowRate: 0,
    });
  });
});
