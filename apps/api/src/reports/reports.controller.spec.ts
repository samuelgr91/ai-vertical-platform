import { BadRequestException } from '@nestjs/common';
import { ReportsController } from './reports.controller';
import type { ReportsService } from './reports.service';

describe('ReportsController', () => {
  const request = { user: { tenantId: 'tenant-1' } };

  it('passes a validated interval and authenticated tenant to the service', async () => {
    const service = {
      getSummary: jest.fn().mockResolvedValue({}),
      getAiUsage: jest.fn().mockResolvedValue([]),
    } as unknown as ReportsService;
    const controller = new ReportsController(service);

    await controller.getSummary(
      request,
      '2026-07-01T00:00:00.000Z',
      '2026-07-31T00:00:00.000Z',
    );

    expect(
      (service as unknown as { getSummary: jest.Mock }).getSummary,
    ).toHaveBeenCalledWith(
      'tenant-1',
      new Date('2026-07-01T00:00:00.000Z'),
      new Date('2026-07-31T00:00:00.000Z'),
    );
  });

  it('rejects invalid, inverted and unbounded report ranges', () => {
    const service = {
      getSummary: jest.fn(),
      getAiUsage: jest.fn(),
    } as unknown as ReportsService;
    const controller = new ReportsController(service);

    expect(() => controller.getSummary(request, 'invalid', undefined)).toThrow(
      BadRequestException,
    );
    expect(() =>
      controller.getAiUsage(
        request,
        '2026-08-01T00:00:00.000Z',
        '2026-07-01T00:00:00.000Z',
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      controller.getSummary(
        request,
        '2024-01-01T00:00:00.000Z',
        '2026-07-01T00:00:00.000Z',
      ),
    ).toThrow(BadRequestException);
  });
});
