const COMMON_REQUIRED_VARIABLES = [
  'NODE_ENV',
  'DATABASE_URL',
  'AI_SERVICE_URL',
  'INTERNAL_SERVICE_TOKEN',
] as const;

const API_REQUIRED_VARIABLES = [
  ...COMMON_REQUIRED_VARIABLES,
  'API_PORT',
  'API_PREFIX',
  'FRONTEND_URL',
  'JWT_SECRET',
  'WHATSAPP_APP_SECRET',
] as const;

const WORKER_REQUIRED_VARIABLES = COMMON_REQUIRED_VARIABLES;

const COMMON_POSITIVE_INTEGER_DEFAULTS = {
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
  GOOGLE_CALENDAR_SYNC_POLL_MS: '1000',
  GOOGLE_CALENDAR_SYNC_FALLBACK_MS: '60000',
  GOOGLE_CALENDAR_SYNC_LEASE_MS: '60000',
  GOOGLE_CALENDAR_SYNC_BATCH_SIZE: '10',
  GOOGLE_CALENDAR_INITIAL_LOOKBACK_DAYS: '90',
  GOOGLE_CALENDAR_WATCH_POLL_MS: '60000',
  GOOGLE_CALENDAR_WATCH_TTL_SECONDS: '604800',
  GOOGLE_CALENDAR_WATCH_RENEW_BEFORE_MS: '86400000',
  GOOGLE_CALENDAR_WATCH_BATCH_SIZE: '10',
  CALENDAR_BOOKING_LOCK_TTL_MS: '30000',
  CALENDAR_BOOKING_LOCK_WAIT_MS: '8000',
  CALENDAR_BOOKING_LOCK_RETRY_MS: '100',
  RESCHEDULE_RESERVATION_TTL_MS: '300000',
  RESCHEDULE_EXPIRATION_POLL_MS: '2000',
  RESCHEDULE_EXPIRATION_BATCH_SIZE: '50',
} as const;

const API_POSITIVE_INTEGER_DEFAULTS = {
  ...COMMON_POSITIVE_INTEGER_DEFAULTS,
  WEBHOOK_MAX_BODY_BYTES: '262144',
  WEBHOOK_RATE_LIMIT_MAX: '120',
  WEBHOOK_RATE_LIMIT_WINDOW_MS: '60000',
} as const;

const DEVELOPMENT_SECRET_PLACEHOLDERS = new Set([
  'change-me',
  'dev-internal-token-change-in-production',
  'replace-with-a-random-32-plus-character-token',
  'replace-with-your-meta-app-secret',
]);

function requireVariables(
  config: Record<string, unknown>,
  requiredVariables: readonly string[],
): void {
  for (const variable of requiredVariables) {
    const value = config[variable];
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`Missing environment variable: ${variable}`);
    }
  }
}

function validateSharedSecrets(config: Record<string, unknown>): void {
  const internalToken = String(config.INTERNAL_SERVICE_TOKEN);
  if (internalToken.length < 32) {
    throw new Error(
      'Invalid environment variable: INTERNAL_SERVICE_TOKEN must contain at least 32 characters',
    );
  }

  if (
    config.NODE_ENV === 'production' &&
    DEVELOPMENT_SECRET_PLACEHOLDERS.has(internalToken)
  ) {
    throw new Error(
      'Invalid environment variable: INTERNAL_SERVICE_TOKEN is not production-safe',
    );
  }
}

function validateHttpSecrets(config: Record<string, unknown>): void {
  if (config.NODE_ENV !== 'production') return;

  const jwtSecret = String(config.JWT_SECRET);
  if (jwtSecret.length < 32 || DEVELOPMENT_SECRET_PLACEHOLDERS.has(jwtSecret)) {
    throw new Error(
      'Invalid environment variable: JWT_SECRET is not production-safe',
    );
  }
}

function withApiDefaults(
  config: Record<string, unknown>,
): Record<string, unknown> {
  return withPositiveIntegerDefaults(config, API_POSITIVE_INTEGER_DEFAULTS);
}

function withPositiveIntegerDefaults(
  config: Record<string, unknown>,
  defaults: Record<string, string>,
): Record<string, unknown> {
  const result = { ...config };
  for (const [name, fallback] of Object.entries(defaults)) {
    const raw = result[name] ?? fallback;
    const numeric = Number(raw);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) {
      throw new Error(
        `Invalid environment variable: ${name} must be a positive integer`,
      );
    }
    result[name] = String(numeric);
  }
  return result;
}

/** Configuration for the HTTP API, including provider-facing secrets. */
export function validateEnv(config: Record<string, unknown>) {
  const normalized = withApiDefaults(config);
  requireVariables(normalized, API_REQUIRED_VARIABLES);
  validateSharedSecrets(normalized);
  validateHttpSecrets(normalized);

  if (String(normalized.WHATSAPP_APP_SECRET).length < 16) {
    throw new Error(
      'Invalid environment variable: WHATSAPP_APP_SECRET must contain at least 16 characters',
    );
  }
  if (
    normalized.NODE_ENV === 'production' &&
    DEVELOPMENT_SECRET_PLACEHOLDERS.has(String(normalized.WHATSAPP_APP_SECRET))
  ) {
    throw new Error(
      'Invalid environment variable: WHATSAPP_APP_SECRET is not production-safe',
    );
  }

  return normalized;
}

/**
 * The queue worker has no provider-facing HTTP endpoint and therefore must
 * not receive the Meta app secret. It still needs the internal service token
 * for authenticated NestJS -> FastAPI calls.
 */
export function validateWorkerEnv(config: Record<string, unknown>) {
  const normalized = withPositiveIntegerDefaults(
    config,
    COMMON_POSITIVE_INTEGER_DEFAULTS,
  );
  requireVariables(normalized, WORKER_REQUIRED_VARIABLES);
  validateSharedSecrets(normalized);
  return normalized;
}
