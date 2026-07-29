/**
 * Returns a bounded diagnostic that cannot serialize Axios/Gaxios request
 * config, authorization headers, provider payloads or secret-bearing URLs.
 */
export function safeErrorSummary(error: unknown): string {
  const value =
    error && typeof error === 'object'
      ? (error as {
          name?: unknown;
          code?: unknown;
          response?: { status?: unknown };
        })
      : {};
  const parts: string[] = [];

  if (
    typeof value.name === 'string' &&
    /^[A-Za-z][A-Za-z0-9]*$/.test(value.name) &&
    value.name !== 'Error'
  ) {
    parts.push(value.name);
  }
  if (typeof value.code === 'string' && /^[A-Z0-9_-]{1,40}$/.test(value.code)) {
    parts.push(value.code);
  }
  if (typeof value.response?.status === 'number') {
    parts.push(`HTTP_${value.response.status}`);
  }

  return parts.length ? parts.join('/') : 'UNCLASSIFIED_ERROR';
}
