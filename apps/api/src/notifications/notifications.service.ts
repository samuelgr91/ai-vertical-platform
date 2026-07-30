import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(tenantId: string, type: string, title: string, body: string, metadata?: unknown) {
    return this.prisma.notification.create({
      data: {
        tenantId,
        type,
        title,
        body,
        metadata: metadata ? JSON.parse(JSON.stringify(metadata)) : undefined,
      },
    });
  }

  async list(tenantId: string, unreadOnly = false) {
    const items = await this.prisma.notification.findMany({
      where: { tenantId, ...(unreadOnly ? { read: false } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return items.map((item) => this.toResponse(item));
  }

  async unreadCount(tenantId: string) {
    const count = await this.prisma.notification.count({ where: { tenantId, read: false } });
    return { count };
  }

  async markRead(tenantId: string, id: string) {
    await this.prisma.notification.updateMany({ where: { id, tenantId }, data: { read: true } });
    return { id };
  }

  async markAllRead(tenantId: string) {
    await this.prisma.notification.updateMany({ where: { tenantId, read: false }, data: { read: true } });
    return { updated: true };
  }

  private toResponse(n: {
    id: string;
    type: string;
    title: string;
    body: string;
    read: boolean;
    createdAt: Date;
  }) {
    return { id: n.id, type: n.type, title: n.title, body: n.body, read: n.read, createdAt: n.createdAt.toISOString() };
  }
}
