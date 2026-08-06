import { BadRequestException, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { CalendarOAuthStateService } from './calendar-oauth-state.service';

describe('CalendarOAuthStateService', () => {
  function setup() {
    const prisma = {
      professional: { findFirst: jest.fn() },
      googleCalendarOAuthState: {
        create: jest.fn(),
        findFirst: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    return {
      prisma,
      service: new CalendarOAuthStateService(prisma as never),
    };
  }

  it('stores only a SHA-256 hash of a random opaque state', async () => {
    const { prisma, service } = setup();
    const raw = await service.create({ tenantId: 'tenant-a' });

    expect(raw).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(raw).not.toContain('tenant-a');
    expect(prisma.googleCalendarOAuthState.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        stateHash: createHash('sha256').update(raw).digest('hex'),
        tenantId: 'tenant-a',
        professionalId: null,
      }),
    });
    expect(
      JSON.stringify(prisma.googleCalendarOAuthState.create.mock.calls[0][0]),
    ).not.toContain(raw);
  });

  it('refuses to mint a professional state across tenants', async () => {
    const { prisma, service } = setup();
    prisma.professional.findFirst.mockResolvedValue(null);
    await expect(
      service.create({ tenantId: 'tenant-a', professionalId: 'pro-b' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('validates and consumes a state exactly once', async () => {
    const { prisma, service } = setup();
    prisma.googleCalendarOAuthState.findFirst.mockResolvedValue({
      tenantId: 'tenant-a',
      professionalId: 'pro-a',
    });
    prisma.googleCalendarOAuthState.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(service.validate('opaque')).resolves.toEqual({
      tenantId: 'tenant-a',
      professionalId: 'pro-a',
    });
    await expect(service.consume('opaque')).resolves.toBeUndefined();
    await expect(service.consume('opaque')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('rejects an expired or unknown state without exposing an owner', async () => {
    const { prisma, service } = setup();
    prisma.googleCalendarOAuthState.findFirst.mockResolvedValue(null);
    await expect(service.validate('unknown')).rejects.toMatchObject({
      response: expect.objectContaining({
        message: expect.stringMatching(/inválido|expirado/i),
      }),
    });
  });
});
