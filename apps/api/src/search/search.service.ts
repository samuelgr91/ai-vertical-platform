import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class SearchService {
  constructor(private readonly prisma: PrismaService) {}

  async search(tenantId: string, q: string) {
    if (!q || q.trim().length < 2) return { contacts: [], cases: [], events: [], documents: [] };

    const term = q.trim();
    const mode = 'insensitive' as const;

    const [contacts, cases, events, documents] = await Promise.all([
      this.prisma.contact.findMany({
        where: {
          tenantId,
          OR: [
            { name: { contains: term, mode } },
            { email: { contains: term, mode } },
            { phone: { contains: term, mode } },
            { documentNumber: { contains: term, mode } },
          ],
        },
        take: 5,
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.caseRecord.findMany({
        where: { tenantId, title: { contains: term, mode } },
        include: { contact: { select: { name: true } } },
        take: 5,
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.event.findMany({
        where: {
          tenantId,
          status: { not: 'cancelled' },
          OR: [{ title: { contains: term, mode } }],
        },
        take: 5,
        orderBy: { startsAt: 'asc' },
      }),
      this.prisma.document.findMany({
        where: {
          tenantId,
          OR: [
            { title: { contains: term, mode } },
            { documentType: { contains: term, mode } },
          ],
        },
        take: 5,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      contacts: contacts.map((c) => ({
        id: c.id,
        title: c.name,
        subtitle: c.email ?? c.phone ?? '',
        href: `/contacts/${c.id}`,
      })),
      cases: cases.map((c) => {
        const meta = (c.metadata ?? {}) as Record<string, unknown>;
        return {
          id: c.id,
          title: c.title,
          subtitle: (c as typeof c & { contact?: { name: string } | null }).contact?.name ?? (meta.assignee as string) ?? c.status,
          href: `/cases`,
        };
      }),
      events: events.map((e) => ({
        id: e.id,
        title: e.title,
        subtitle: new Date(e.startsAt).toLocaleString('pt-BR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }),
        href: `/events`,
      })),
      documents: documents.map((d) => ({
        id: d.id,
        title: d.title,
        subtitle: d.documentType,
        href: `/documents`,
      })),
    };
  }
}
