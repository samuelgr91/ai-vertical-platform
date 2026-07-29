import type { ConfigService } from '@nestjs/config';
import {
  PayloadTooLargeException,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { MetaWebhookSignatureGuard } from './meta-webhook-signature.guard';

const SECRET = 'meta-test-secret-with-enough-entropy';

function contextFor(
  body: Buffer | undefined,
  signature?: string,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        rawBody: body,
        headers: signature ? { 'x-hub-signature-256': signature } : {},
      }),
    }),
  } as unknown as ExecutionContext;
}

function signatureFor(body: Buffer): string {
  return `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
}

describe('MetaWebhookSignatureGuard', () => {
  const config = {
    get: jest.fn((key: string, fallback?: string) => {
      if (key === 'WHATSAPP_APP_SECRET') return SECRET;
      if (key === 'WEBHOOK_MAX_BODY_BYTES') return '1024';
      return fallback;
    }),
  } as unknown as ConfigService;
  const guard = new MetaWebhookSignatureGuard(config);

  it('accepts a valid HMAC over the exact raw body', () => {
    const body = Buffer.from('{"entry":[]}');
    expect(guard.canActivate(contextFor(body, signatureFor(body)))).toBe(true);
  });

  it.each([
    ['missing header', Buffer.from('{"entry":[]}'), undefined],
    [
      'modified body',
      Buffer.from('{"entry":[{"changed":true}]}'),
      signatureFor(Buffer.from('{"entry":[]}')),
    ],
    ['missing raw body', undefined, `sha256=${'a'.repeat(64)}`],
  ])('rejects %s before the controller runs', (_name, body, signature) => {
    expect(() => guard.canActivate(contextFor(body, signature))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects an oversized payload before persistence', () => {
    const body = Buffer.alloc(1025, 1);
    expect(() =>
      guard.canActivate(contextFor(body, signatureFor(body))),
    ).toThrow(PayloadTooLargeException);
  });
});
