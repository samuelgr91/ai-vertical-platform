import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { JwtPayload } from './strategies/jwt.strategy';

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findFirst({
      where: { email: dto.email },
      include: {
        tenant: true,
        roles: { include: { role: true } },
      },
    });

    if (!user || !user.passwordHash) {
      throw new UnauthorizedException('Credenciais inválidas');
    }

    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) throw new UnauthorizedException('Credenciais inválidas');

    return this.buildSession(user);
  }

  async register(dto: RegisterDto) {
    const existing = await this.prisma.user.findFirst({
      where: { tenantId: dto.tenantId, email: dto.email },
    });
    if (existing) throw new ConflictException('E-mail já cadastrado neste tenant');

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const user = await this.prisma.user.create({
      data: {
        tenantId: dto.tenantId,
        name: dto.name,
        email: dto.email,
        passwordHash,
      },
      include: {
        tenant: true,
        roles: { include: { role: true } },
      },
    });

    return this.buildSession(user);
  }

  private buildSession(user: {
    id: string;
    name: string;
    email: string;
    tenantId: string;
    tenant: { id: string; name: string; slug: string; vertical: string };
    roles: Array<{ role: { name: string } }>;
  }) {
    const role = user.roles[0]?.role.name.toLowerCase() ?? 'admin';
    const vertical = user.tenant.vertical.toLowerCase();

    const payload: JwtPayload = {
      sub: user.id,
      tenantId: user.tenantId,
      email: user.email,
      name: user.name,
      role,
      tenant: {
        id: user.tenant.id,
        name: user.tenant.name,
        slug: user.tenant.slug,
        vertical,
      },
    };

    return {
      token: this.jwt.sign(payload),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role,
        tenant: payload.tenant,
      },
    };
  }
}
