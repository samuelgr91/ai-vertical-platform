import { ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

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
    const request = context.switchToHttp().getRequest();
    const internalToken = request.headers['x-internal-token'] as string | undefined;
    const configuredToken = this.configService.get<string>('INTERNAL_SERVICE_TOKEN');
    if (internalToken && configuredToken && internalToken === configuredToken) {
      const tenantId = request.headers['x-tenant-id'] as string | undefined;
      if (tenantId) {
        request.user = { sub: 'service', tenantId };
        return true;
      }
    }

    return super.canActivate(context);
  }
}
