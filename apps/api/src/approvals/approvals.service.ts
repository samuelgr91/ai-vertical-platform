import { Injectable, NotFoundException } from '@nestjs/common';
import { ApprovalStatus } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class ApprovalsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(tenantId: string) {
    const approvals = await this.prisma.approval.findMany({
      where: { tenantId },
      include: { agentRun: { select: { agentId: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return approvals.map((a) => this.toResponse(a));
  }

  async decide(tenantId: string, id: string, decision: 'approved' | 'rejected', approvedBy?: string) {
    const approval = await this.prisma.approval.findFirst({ where: { id, tenantId } });
    if (!approval) throw new NotFoundException('Aprovação não encontrada');
    if (approval.status !== ApprovalStatus.PENDING) {
      throw new NotFoundException('Aprovação já foi processada');
    }

    const updated = await this.prisma.approval.update({
      where: { id },
      data: {
        status: decision === 'approved' ? ApprovalStatus.APPROVED : ApprovalStatus.REJECTED,
        approvedBy: approvedBy ?? 'system',
      },
      include: { agentRun: { select: { agentId: true } } },
    });

    // If approved, mark the associated AgentRun as completed
    if (decision === 'approved' && updated.agentRunId) {
      await this.prisma.agentRun.update({
        where: { id: updated.agentRunId },
        data: { status: 'completed' },
      });
    }

    return this.toResponse(updated);
  }

  private toResponse(approval: {
    id: string;
    status: ApprovalStatus;
    requestedBy: string | null;
    approvedBy: string | null;
    reason: string | null;
    metadata: unknown;
    createdAt: Date;
  }) {
    const meta = (approval.metadata ?? {}) as Record<string, unknown>;
    const statusMap: Record<ApprovalStatus, string> = {
      [ApprovalStatus.PENDING]: 'pending',
      [ApprovalStatus.APPROVED]: 'approved',
      [ApprovalStatus.REJECTED]: 'rejected',
      [ApprovalStatus.CANCELED]: 'rejected',
    };

    return {
      id: approval.id,
      agentName: (meta.agentName as string) ?? approval.requestedBy ?? 'Agente',
      conversationTitle: (meta.conversationTitle as string) ?? 'Conversa',
      contactName: (meta.contactName as string) ?? '—',
      reason: approval.reason ?? '',
      preview: (meta.preview as string) ?? '',
      status: statusMap[approval.status] ?? 'pending',
      requestedAt: approval.createdAt.toISOString(),
    };
  }
}
