const SAFE_ATTRIBUTE_KEYS = new Set([
  'attempt',
  'attemptNumber',
  'maxAttempts',
  'queueAttempt',
  'sequence',
  'statusCode',
  'statusClass',
  'operation',
  'version',
  'expectedVersion',
  'resultVersion',
  'replayed',
  'retryable',
  'queue',
  'queueState',
  'dependency',
  'count',
  'deletedCount',
  'lockOutcome',
  'processingStatus',
  'deliveryStatus',
  'source',
  'method',
  'route',
  'signal',
]);

const SENSITIVE_KEY =
  /(authorization|cookie|secret|token|password|api.?key|message|content|prompt|input|output|reply|payload|body|phone|email|name|document|symptom|clinical|medical)/i;

function safeScalar(value: unknown): string | number | boolean | null {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null
  ) {
    if (typeof value === 'string') return value.slice(0, 200);
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  }
  return null;
}

/**
 * Operational metadata is allow-listed instead of merely black-listed. This
 * prevents a future caller from accidentally attaching a webhook body or
 * conversation excerpt to a log/audit event.
 */
export function sanitizeObservabilityAttributes(
  attributes: Record<string, unknown> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (!attributes) return undefined;
  const sanitized: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!SAFE_ATTRIBUTE_KEYS.has(key) || SENSITIVE_KEY.test(key)) continue;
    sanitized[key] = safeScalar(value);
  }
  return Object.keys(sanitized).length ? sanitized : undefined;
}

export function containsSensitiveObservabilityKey(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return Object.keys(value).some((key) => SENSITIVE_KEY.test(key));
}
