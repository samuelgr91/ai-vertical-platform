import { constantTimeEqual } from './constant-time';

describe('constantTimeEqual', () => {
  it('accepts equal values and rejects different values and lengths', () => {
    expect(constantTimeEqual('same-secret', 'same-secret')).toBe(true);
    expect(constantTimeEqual('same-secreu', 'same-secret')).toBe(false);
    expect(constantTimeEqual('short', 'a-much-longer-secret')).toBe(false);
  });

  it('rejects absent values', () => {
    expect(constantTimeEqual(undefined, 'configured')).toBe(false);
    expect(constantTimeEqual('supplied', undefined)).toBe(false);
  });
});
