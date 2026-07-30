import type { JwtPayload } from '../auth/strategies/jwt.strategy';
import { OperationsController } from './operations.controller';
import type { OperationsService } from './operations.service';

describe('OperationsController', () => {
  it('uses only the authenticated tenant for overview and events', async () => {
    const service = {
      overview: jest.fn().mockResolvedValue({ generatedAt: 'now' }),
      events: jest.fn().mockResolvedValue({ data: [] }),
    } as unknown as OperationsService;
    const controller = new OperationsController(service);
    const user = {
      sub: 'operator-1',
      tenantId: 'tenant-from-jwt',
    } as JwtPayload;

    await controller.overview(user, {});
    await controller.events(user, {
      correlationId: 'corr-1',
      page: 1,
      pageSize: 25,
    });

    expect(
      (service as unknown as { overview: jest.Mock }).overview,
    ).toHaveBeenCalledWith('tenant-from-jwt', {});
    expect(
      (service as unknown as { events: jest.Mock }).events,
    ).toHaveBeenCalledWith(
      'tenant-from-jwt',
      expect.objectContaining({ correlationId: 'corr-1' }),
    );
  });
});
