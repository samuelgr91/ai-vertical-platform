import { ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import type { Request } from 'express';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { authenticateInternalService } from '../internal-service-auth';

type AuthenticatedRequest = Request & {
  user?: { sub: string; tenantId: string };
};

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(
    private reflector: Reflector,
    private configService: ConfigService,
  ) {
    super();
  }

  canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    // Allow internal AI service calls with service token + tenant header
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const configuredToken = this.configService.get<string>(
      'INTERNAL_SERVICE_TOKEN',
    );
    const tenantId = authenticateInternalService(
      request.headers,
      configuredToken,
    );
    if (tenantId) {
      request.user = { sub: 'service', tenantId };
      return true;
    }

    return super.canActivate(context);
  }
}
