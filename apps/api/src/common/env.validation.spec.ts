import { validateEnv, validateWorkerEnv } from './env.validation';

const BASE = {
  NODE_ENV: 'test',
  API_PORT: '3000',
  API_PREFIX: 'api',
  FRONTEND_URL: 'http://localhost:8080',
  JWT_SECRET: 'test-jwt-secret',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
  AI_SERVICE_URL: 'http://localhost:8000',
  INTERNAL_SERVICE_TOKEN: 'internal-test-token-with-at-least-32-chars',
  WHATSAPP_APP_SECRET: 'meta-test-secret-with-enough-entropy',
};

const WORKER_BASE = {
  NODE_ENV: BASE.NODE_ENV,
  DATABASE_URL: BASE.DATABASE_URL,
  AI_SERVICE_URL: BASE.AI_SERVICE_URL,
  INTERNAL_SERVICE_TOKEN: BASE.INTERNAL_SERVICE_TOKEN,
};

function withoutMetaSecret(): Record<string, string> {
  const result: Record<string, string> = { ...BASE };
  delete result.WHATSAPP_APP_SECRET;
  return result;
}

describe('environment security validation', () => {
  it('refuses to start the HTTP API without the Meta app secret', () => {
    const missing = withoutMetaSecret();
    expect(() => validateEnv(missing)).toThrow(
      'Missing environment variable: WHATSAPP_APP_SECRET',
    );
  });

  it('refuses short internal tokens and invalid abuse-control limits', () => {
    expect(() =>
      validateEnv({ ...BASE, INTERNAL_SERVICE_TOKEN: 'short' }),
    ).toThrow('INTERNAL_SERVICE_TOKEN');
    expect(() => validateEnv({ ...BASE, WEBHOOK_RATE_LIMIT_MAX: '0' })).toThrow(
      'WEBHOOK_RATE_LIMIT_MAX',
    );
  });

  it('applies bounded HTTP defaults and keeps the Meta secret out of workers', () => {
    expect(validateEnv(BASE)).toMatchObject({
      WEBHOOK_MAX_BODY_BYTES: '262144',
      WEBHOOK_RATE_LIMIT_MAX: '120',
      WEBHOOK_RATE_LIMIT_WINDOW_MS: '60000',
    });

    const worker = WORKER_BASE;
    expect(validateWorkerEnv(worker)).toEqual({
      ...worker,
      READINESS_TIMEOUT_MS: '2000',
      WORKER_OBSERVABILITY_PORT: '9464',
      OBSERVABILITY_EVENT_RETENTION_DAYS: '30',
      OBSERVABILITY_RETENTION_INTERVAL_MS: '3600000',
      CALENDAR_OUTBOX_POLL_MS: '2000',
      CALENDAR_OUTBOX_BATCH_SIZE: '10',
      CALENDAR_OUTBOX_LEASE_MS: '60000',
      CALENDAR_OUTBOX_MAX_ATTEMPTS: '8',
      CALENDAR_RECONCILIATION_INTERVAL_MS: '300000',
      CALENDAR_RECONCILIATION_BATCH_SIZE: '25',
      CALENDAR_RECONCILIATION_STALE_MS: '900000',
      CALENDAR_BOOKING_LOCK_TTL_MS: '30000',
      CALENDAR_BOOKING_LOCK_WAIT_MS: '8000',
      CALENDAR_BOOKING_LOCK_RETRY_MS: '100',
      GOOGLE_CALENDAR_SYNC_POLL_MS: '1000',
      GOOGLE_CALENDAR_SYNC_FALLBACK_MS: '60000',
      GOOGLE_CALENDAR_SYNC_LEASE_MS: '60000',
      GOOGLE_CALENDAR_SYNC_BATCH_SIZE: '10',
      GOOGLE_CALENDAR_INITIAL_LOOKBACK_DAYS: '90',
      GOOGLE_CALENDAR_WATCH_POLL_MS: '60000',
      GOOGLE_CALENDAR_WATCH_RENEW_BEFORE_MS: '86400000',
      GOOGLE_CALENDAR_WATCH_TTL_SECONDS: '604800',
      GOOGLE_CALENDAR_WATCH_BATCH_SIZE: '10',
      RESCHEDULE_RESERVATION_TTL_MS: '300000',
      RESCHEDULE_EXPIRATION_POLL_MS: '2000',
      RESCHEDULE_EXPIRATION_BATCH_SIZE: '50',
    });
  });

  it('does not require HTTP ports, frontend or JWT secrets in the worker', () => {
    expect(() => validateWorkerEnv(WORKER_BASE)).not.toThrow();
  });

  it('rejects development placeholders in production', () => {
    expect(() =>
      validateEnv({
        ...BASE,
        NODE_ENV: 'production',
        JWT_SECRET: 'change-me',
      }),
    ).toThrow('JWT_SECRET');
    expect(() =>
      validateEnv({
        ...BASE,
        NODE_ENV: 'production',
        JWT_SECRET: 'production-jwt-secret-with-at-least-32-chars',
        INTERNAL_SERVICE_TOKEN: 'dev-internal-token-change-in-production',
      }),
    ).toThrow('INTERNAL_SERVICE_TOKEN');
    expect(() =>
      validateEnv({
        ...BASE,
        NODE_ENV: 'production',
        JWT_SECRET: 'production-jwt-secret-with-at-least-32-chars',
        WHATSAPP_APP_SECRET: 'replace-with-your-meta-app-secret',
      }),
    ).toThrow('WHATSAPP_APP_SECRET');
  });
});
