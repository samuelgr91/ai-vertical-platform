import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Compares secret material without leaking a useful prefix/length timing
 * signal. Hashing first gives timingSafeEqual two fixed-size buffers even when
 * the attacker supplies a value with a different length.
 */
export function constantTimeEqual(
  supplied: string | undefined,
  expected: string | undefined,
): boolean {
  if (typeof supplied !== 'string' || typeof expected !== 'string') {
    return false;
  }

  const suppliedDigest = createHash('sha256').update(supplied).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(suppliedDigest, expectedDigest);
}
