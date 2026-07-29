import type { IncomingHttpHeaders } from 'node:http';
import { constantTimeEqual } from '../common/security/constant-time';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Returns the authenticated tenant boundary for an internal request.
 * The LLM/FastAPI cannot authenticate merely by choosing a tenant header: it
 * must also possess the service token, and malformed tenant ids are rejected.
 */
export function authenticateInternalService(
  headers: IncomingHttpHeaders,
  configuredToken: string | undefined,
): string | null {
  const suppliedToken = headers['x-internal-token'];
  const tenantId = headers['x-tenant-id'];
  if (
    typeof suppliedToken !== 'string' ||
    typeof tenantId !== 'string' ||
    !UUID.test(tenantId) ||
    !constantTimeEqual(suppliedToken, configuredToken)
  ) {
    return null;
  }
  return tenantId;
}
