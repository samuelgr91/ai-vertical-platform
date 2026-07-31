/**
 * Environment ownership for the two independent NestJS processes.
 *
 * The HTTP layer receives provider-facing ingress secrets from `.env.api`.
 * The worker deliberately loads only `.env`, so a queue consumer never gets
 * the Meta App Secret. Values already present in the process environment keep
 * the highest precedence, which is what container/secret-store deployments
 * need.
 */
export const API_ENV_FILE_PATHS = ['.env.api', '.env'] as const;

export const WORKER_ENV_FILE_PATHS = ['.env'] as const;
