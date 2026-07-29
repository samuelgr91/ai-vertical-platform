import { safeErrorSummary } from './safe-error';

describe('safeErrorSummary', () => {
  it('keeps bounded codes and strips messages, headers and URLs', () => {
    const secret = 'internal-test-token-with-at-least-32-chars';
    const summary = safeErrorSummary({
      name: 'AxiosError',
      code: 'ECONNRESET',
      message: `failed with ${secret}`,
      response: { status: 503 },
      config: {
        url: `https://provider.test/?token=${secret}`,
        headers: { Authorization: `Bearer ${secret}` },
      },
    });

    expect(summary).toBe('AxiosError/ECONNRESET/HTTP_503');
    expect(summary).not.toContain(secret);
    expect(summary).not.toContain('provider.test');
  });
});
