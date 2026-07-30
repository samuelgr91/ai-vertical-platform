import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as crypto from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { InviteUserDto } from './dto/invite-user.dto';

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mailService: MailService,
  ) {}

  async list(tenantId: string) {
    const users = await this.prisma.user.findMany({
      where: { tenantId },
      include: { roles: { include: { role: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return users.map((user) => this.toResponse(user));
  }

  async invite(tenantId: string, dto: InviteUserDto) {
    const existing = await this.prisma.user.findFirst({
      where: { tenantId, email: dto.email },
    });
    if (existing) throw new ConflictException('E-mail já cadastrado neste tenant');

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });

    const tempPassword = crypto.randomBytes(6).toString('hex');
    const passwordHash = await bcrypt.hash(tempPassword, 10);

    const role = await this.upsertRole(tenantId, dto.role);

    const user = await this.prisma.user.create({
      data: {
        tenantId,
        name: dto.name,
        email: dto.email,
        passwordHash,
        status: 'INVITED',
        roles: { create: { roleId: role.id } },
      },
      include: { roles: { include: { role: true } } },
    });

    // Fire-and-forget — email failure never blocks the invite
    this.mailService
      .sendInvite(dto.email, dto.name, tenant?.name ?? 'AI Vertical Platform', tempPassword)
      .catch(() => void 0);

    return { user: this.toResponse(user), tempPassword };
  }

  async updateStatus(tenantId: string, id: string, status: 'ACTIVE' | 'INACTIVE') {
    const user = await this.prisma.user.findFirst({ where: { id, tenantId } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    const updated = await this.prisma.user.update({
      where: { id },
      data: { status },
      include: { roles: { include: { role: true } } },
    });
    return this.toResponse(updated);
  }

  async updateRole(tenantId: string, id: string, roleName: 'admin' | 'operator') {
    const user = await this.prisma.user.findFirst({ where: { id, tenantId } });
    if (!user) throw new NotFoundException('Usuário não encontrado');

    const role = await this.upsertRole(tenantId, roleName);

    await this.prisma.userRole.deleteMany({ where: { userId: id } });
    await this.prisma.userRole.create({ data: { userId: id, roleId: role.id } });

    const updated = await this.prisma.user.findFirst({
      where: { id },
      include: { roles: { include: { role: true } } },
    });
    return this.toResponse(updated!);
  }

  private async upsertRole(tenantId: string, roleName: string) {
    return this.prisma.role.upsert({
      where: { tenantId_name: { tenantId, name: roleName } },
      update: {},
      create: { tenantId, name: roleName },
    });
  }

  private toResponse(u: {
    id: string;
    name: string;
    email: string;
    status: string;
    createdAt: Date;
    roles: Array<{ role: { name: string } }>;
  }) {
    return {
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.roles[0]?.role.name ?? 'operator',
      status: u.status.toLowerCase() as 'active' | 'inactive' | 'invited',
      createdAt: u.createdAt.toISOString(),
    };
  }
}
