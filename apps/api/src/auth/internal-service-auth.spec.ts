import { authenticateInternalService } from './internal-service-auth';

const TOKEN = 'internal-test-token-with-at-least-32-chars';
const TENANT_ID = 'eecb4c0b-19da-4cb7-a91d-8e1fd82c1206';

describe('authenticateInternalService', () => {
  it('accepts only a valid token paired with a UUID tenant boundary', () => {
    expect(
      authenticateInternalService(
        {
          'x-internal-token': TOKEN,
          'x-tenant-id': TENANT_ID,
        },
        TOKEN,
      ),
    ).toBe(TENANT_ID);
  });

  it.each([
    ['wrong token', 'wrong-token-with-at-least-thirty-two-chars', TENANT_ID],
    ['missing token', undefined, TENANT_ID],
    ['missing tenant', TOKEN, undefined],
    ['malformed tenant', TOKEN, 'tenant-chosen-by-model'],
  ])('rejects %s', (_name, token, tenantId) => {
    expect(
      authenticateInternalService(
        {
          'x-internal-token': token,
          'x-tenant-id': tenantId,
        },
        TOKEN,
      ),
    ).toBeNull();
  });
});
