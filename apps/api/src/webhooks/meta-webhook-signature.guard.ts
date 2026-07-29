import {
  CanActivate,
  ExecutionContext,
  Injectable,
  PayloadTooLargeException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { constantTimeEqual } from '../common/security/constant-time';

export const META_SIGNATURE_HEADER = 'x-hub-signature-256';

/**
 * Authenticates a Meta webhook before the controller can touch PostgreSQL or
 * BullMQ. The HMAC covers the exact bytes received, not a re-serialized object.
 */
@Injectable()
export class MetaWebhookSignatureGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<RawBodyRequest<Request>>();
    const rawBody = request.rawBody;
    const maxBodyBytes = Number(
      this.config.get<string>('WEBHOOK_MAX_BODY_BYTES', '262144'),
    );

    if (!Buffer.isBuffer(rawBody)) {
      throw new UnauthorizedException({
        code: 'INVALID_WEBHOOK_SIGNATURE',
        message: 'Corpo bruto indisponível para validar a assinatura.',
      });
    }
    if (rawBody.length > maxBodyBytes) {
      throw new PayloadTooLargeException({
        code: 'WEBHOOK_PAYLOAD_TOO_LARGE',
        message: 'Payload do webhook excede o limite permitido.',
      });
    }

    const suppliedHeader = request.headers[META_SIGNATURE_HEADER];
    const supplied =
      typeof suppliedHeader === 'string' ? suppliedHeader : undefined;
    if (!supplied || !/^sha256=[a-f0-9]{64}$/.test(supplied)) {
      throw this.invalidSignature();
    }

    const appSecret = this.config.get<string>('WHATSAPP_APP_SECRET');
    const expected = `sha256=${createHmac('sha256', appSecret ?? '')
      .update(rawBody)
      .digest('hex')}`;
    if (!appSecret || !constantTimeEqual(supplied, expected)) {
      throw this.invalidSignature();
    }

    return true;
  }

  private invalidSignature(): UnauthorizedException {
    return new UnauthorizedException({
      code: 'INVALID_WEBHOOK_SIGNATURE',
      message: 'Assinatura do webhook ausente ou inválida.',
    });
  }
}
