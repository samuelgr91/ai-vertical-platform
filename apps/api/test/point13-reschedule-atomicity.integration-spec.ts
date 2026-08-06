/**
 * Point 13 — real PostgreSQL + Redis reschedule atomicity.
 *
 * Two independent Prisma clients contend on the same versions and unique slot
 * index. Calendar/LLM/WhatsApp are deterministic fakes: this suite proves the
 * database and lock boundaries without making external calls.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import {
  PrismaClient,
  EventRescheduleStatus,
} from '../src/generated/prisma/client';
import type { CalendarService } from '../src/calendar/calendar.service';
import { CalendarAuthorityService } from '../src/calendar/calendar-authority.service';
import { CalendarMutationService } from '../src/calendar/calendar-mutation.service';
import { CalendarScheduleLockService } from '../src/calendar/calendar-schedule-lock.service';
import { deterministicGoogleEventId } from '../src/calendar-consistency/calendar-consistency.helpers';
import type { CalendarReconciliationService } from '../src/calendar-consistency/calendar-reconciliation.service';
import {
  ConversationLockLostError,
  IdempotencyKeyReusedError,
} from '../src/conversations/agent-state.errors';
import {
  EventVersionConflictError,
  RescheduleConflictError,
} from '../src/events/event-reschedule.errors';
import { EventRescheduleService } from '../src/events/event-reschedule.service';
import { EventsService } from '../src/events/events.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  ConversationLockService,
  LockHandle,
} from '../src/redis/conversation-lock.service';
import { RedisService } from '../src/redis/redis.service';

const DATABASE_URL = process.env.DATABASE_URL;

function makeClient(): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: DATABASE_URL }),
  });
}

function config(): ConfigService {
  return {
    get: (key: string, fallback?: string) => process.env[key] ?? fallback,
  } as unknown as ConfigService;
}

describe('Point 13 — atomic reschedule with real PostgreSQL and Redis', () => {
  let clientA: PrismaClient;
  let clientB: PrismaClient;
  let redis: RedisService;
  let locks: ConversationLockService;
  let calendarMirror = false;
  let failNextGoogleUpdateAfterApply = false;
  let remoteEvents = new Map<
    string,
    {
      startsAt: string;
      endsAt: string;
      status: string;
      platformEventId?: string;
    }
  >();
  let offered: string[];
  let serviceA: EventRescheduleService;
  let serviceB: EventRescheduleService;
  let lock: LockHandle;

  let tenantId: string;
  let contactId: string;
  let conversationId: string;
  let professionalId: string;
  let eventId: string;
  let targetIso: string;

  const events = {
    getAvailableSlots: jest.fn(() => Promise.resolve(offered)),
  } as unknown as EventsService;
  const calendar = {
    shouldMirrorToGoogle: jest.fn(() => Promise.resolve(calendarMirror)),
    getConnectionFor: jest.fn(() =>
      Promise.resolve({ calendarId: 'point13-integration-calendar' }),
    ),
    getBusyIntervalsFor: jest.fn(() => Promise.resolve([])),
    getGoogleEvent: jest.fn((_tenantId: string, googleEventId: string) =>
      Promise.resolve(remoteEvents.get(googleEventId) ?? null),
    ),
    updateGoogleEvent: jest.fn(
      async (
        _tenantId: string,
        googleEventId: string,
        patch: { startsAt?: string; durationMins?: number },
      ) => {
        const current = remoteEvents.get(googleEventId);
        const startsAt = patch.startsAt ?? current?.startsAt;
        if (!startsAt) throw new Error('missing startsAt in calendar fixture');
        const durationMins = patch.durationMins ?? 30;
        remoteEvents.set(googleEventId, {
          startsAt,
          endsAt: new Date(
            Date.parse(startsAt) + durationMins * 60_000,
          ).toISOString(),
          status: 'confirmed',
          platformEventId: current?.platformEventId,
        });
        if (failNextGoogleUpdateAfterApply) {
          failNextGoogleUpdateAfterApply = false;
          throw new Error('simulated ambiguous provider response');
        }
      },
    ),
  } as unknown as CalendarService;

  const service = (client: PrismaClient) => {
    const scheduleLocks = new CalendarScheduleLockService(redis, config());
    const authority = new CalendarAuthorityService(
      client as unknown as PrismaService,
      calendar,
      scheduleLocks,
    );
    const mutations = new CalendarMutationService(
      client as unknown as PrismaService,
      calendar,
      authority,
    );
    return new EventRescheduleService(
      client as unknown as PrismaService,
      events,
      authority,
      mutations,
      locks,
      config(),
    );
  };

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL required for Point 13 integration');
    }
    clientA = makeClient();
    clientB = makeClient();
    await Promise.all([clientA.$connect(), clientB.$connect()]);
    redis = new RedisService(config());
    redis.onModuleInit();
    await new Promise((resolve) => setTimeout(resolve, 300));
    locks = new ConversationLockService(redis, config());
    serviceA = service(clientA);
    serviceB = service(clientB);
  });

  afterAll(async () => {
    await Promise.all([clientA.$disconnect(), clientB.$disconnect()]);
    await redis.onModuleDestroy();
  });

  beforeEach(async () => {
    calendarMirror = false;
    failNextGoogleUpdateAfterApply = false;
    remoteEvents = new Map();
    jest.clearAllMocks();
    const suffix = randomUUID().slice(0, 8);
    const tenant = await clientA.tenant.create({
      data: {
        name: `point13-${suffix}`,
        slug: `point13-${suffix}`,
        vertical: 'HEALTHCARE',
      },
    });
    tenantId = tenant.id;
    const contact = await clientA.contact.create({
      data: { tenantId, name: 'Paciente Point 13' },
    });
    contactId = contact.id;
    const conversation = await clientA.conversation.create({
      data: { tenantId, contactId, channel: 'WHATSAPP' },
    });
    conversationId = conversation.id;
    const professional = await clientA.professional.create({
      data: { tenantId, name: 'Dra. Concorrência' },
    });
    professionalId = professional.id;

    const target = new Date(Date.now() + 8 * 24 * 60 * 60_000);
    target.setUTCSeconds(0, 0);
    target.setUTCMinutes(target.getUTCMinutes() < 30 ? 30 : 0);
    if (target.getUTCMinutes() === 0)
      target.setUTCHours(target.getUTCHours() + 1);
    targetIso = target.toISOString();
    offered = [targetIso];

    const originalStart = new Date(target.getTime() - 24 * 60 * 60_000);
    const original = await clientA.event.create({
      data: {
        tenantId,
        contactId,
        professionalId,
        title: 'Consulta original',
        type: 'consulta',
        startsAt: originalStart,
        endsAt: new Date(originalStart.getTime() + 30 * 60_000),
        status: 'scheduled',
      },
    });
    eventId = original.id;
    const acquired = await locks.acquire(tenantId, conversationId, {
      waitMs: 500,
      ttlMs: 30_000,
    });
    if (!acquired) throw new Error('could not acquire Point 13 test lock');
    lock = acquired;
  });

  afterEach(async () => {
    await locks.release(lock);
    await clientA.tenant.delete({ where: { id: tenantId } });
  });

  const reserveDto = (
    key = `reserve-${randomUUID()}`,
    expectedEventVersion = 1,
  ) => ({
    conversationId,
    lockToken: lock.token,
    idempotencyKey: key,
    expectedEventVersion,
    startsAt: targetIso,
  });

  const settleDto = (
    eventVersion: number,
    reservationVersion: number,
    key = `settle-${randomUUID()}`,
  ) => ({
    conversationId,
    lockToken: lock.token,
    idempotencyKey: key,
    expectedEventVersion: eventVersion,
    expectedReservationVersion: reservationVersion,
  });

  it('holds the new slot while preserving the original appointment', async () => {
    const result = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('reserve-once'),
    );
    const [original, reservation, attempt] = await Promise.all([
      clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
      clientA.event.findUniqueOrThrow({
        where: { id: result.reservationId },
      }),
      clientA.eventReschedule.findUniqueOrThrow({
        where: { id: result.id },
      }),
    ]);

    expect(original.status).toBe('scheduled');
    expect(original.startsAt.toISOString()).not.toBe(targetIso);
    expect(original.version).toBe(2);
    expect(reservation.status).toBe('reserved');
    expect(reservation.startsAt.toISOString()).toBe(targetIso);
    expect(attempt.status).toBe(EventRescheduleStatus.PENDING);
    expect(result.eventVersion).toBe(2);
  });

  it('rejects another patient in the same tenant without partial persistence', async () => {
    const otherContact = await clientA.contact.create({
      data: { tenantId, name: 'Paciente incorreto' },
    });
    const otherConversation = await clientA.conversation.create({
      data: {
        tenantId,
        contactId: otherContact.id,
        channel: 'WHATSAPP',
      },
    });
    const otherLock = await locks.acquire(tenantId, otherConversation.id, {
      waitMs: 500,
      ttlMs: 30_000,
    });
    if (!otherLock) throw new Error('other-patient lock unavailable');

    try {
      await expect(
        serviceA.reserve(tenantId, eventId, {
          ...reserveDto('wrong-patient'),
          conversationId: otherConversation.id,
          lockToken: otherLock.token,
        }),
      ).rejects.toMatchObject({ status: 404 });

      const [original, attempts, reservations, mutations] = await Promise.all([
        clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
        clientA.eventReschedule.count({ where: { tenantId } }),
        clientA.event.count({ where: { tenantId, status: 'reserved' } }),
        clientA.eventMutation.count({ where: { tenantId } }),
      ]);
      expect(original).toMatchObject({ version: 1, status: 'scheduled' });
      expect(attempts).toBe(0);
      expect(reservations).toBe(0);
      expect(mutations).toBe(0);
    } finally {
      await locks.release(otherLock);
    }
  });

  it('blocks every legacy mutation route from bypassing a replacement hold', async () => {
    const held = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('legacy-bypass-hold'),
    );
    const legacy = new EventsService(
      clientA as unknown as PrismaService,
      calendar,
      {
        reconcileTenantEvents: jest.fn(),
      } as unknown as CalendarReconciliationService,
    );

    await expect(
      legacy.confirmReservation(tenantId, held.reservationId),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      legacy.releaseReservation(tenantId, held.reservationId),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      legacy.update(tenantId, held.reservationId, { title: 'Bypass' }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      legacy.remove(tenantId, held.reservationId),
    ).rejects.toMatchObject({ status: 409 });

    const [original, reservation, attempt, mutations] = await Promise.all([
      clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
      clientA.event.findUniqueOrThrow({
        where: { id: held.reservationId },
      }),
      clientA.eventReschedule.findUniqueOrThrow({ where: { id: held.id } }),
      clientA.eventMutation.count({ where: { tenantId } }),
    ]);
    expect(original).toMatchObject({ status: 'scheduled', version: 2 });
    expect(reservation).toMatchObject({ status: 'reserved', version: 1 });
    expect(attempt).toMatchObject({ status: EventRescheduleStatus.PENDING });
    expect(mutations).toBe(1);
  });

  it('replays the same reserve and confirm keys without another mutation', async () => {
    const held = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('stable-reserve'),
    );
    const replay = await serviceB.reserve(
      tenantId,
      eventId,
      reserveDto('stable-reserve'),
    );
    expect(replay).toEqual(held);

    const confirm = settleDto(
      held.eventVersion,
      held.reservationVersion,
      'stable-confirm',
    );
    const [first, second] = await Promise.all([
      serviceA.confirm(tenantId, eventId, held.id, confirm),
      serviceB.confirm(tenantId, eventId, held.id, confirm),
    ]);
    expect(second).toEqual(first);

    const [original, reservation, ledgers] = await Promise.all([
      clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
      clientA.event.findUniqueOrThrow({
        where: { id: held.reservationId },
      }),
      clientA.eventMutation.count({ where: { tenantId } }),
    ]);
    expect(original.version).toBe(3);
    expect(original.startsAt.toISOString()).toBe(targetIso);
    expect(reservation.status).toBe('cancelled');
    expect(reservation.version).toBe(2);
    expect(ledgers).toBe(2);
  });

  it('rolls back the original version when the target is unavailable', async () => {
    offered = [];
    await expect(
      serviceA.reserve(tenantId, eventId, reserveDto('unavailable')),
    ).rejects.toBeInstanceOf(RescheduleConflictError);
    const [original, attempts, mutations] = await Promise.all([
      clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
      clientA.eventReschedule.count({ where: { tenantId } }),
      clientA.eventMutation.count({ where: { tenantId } }),
    ]);
    expect(original.version).toBe(1);
    expect(attempts).toBe(0);
    expect(mutations).toBe(0);
  });

  it('allows exactly one concurrent hold for the same original/version', async () => {
    const outcomes = await Promise.allSettled([
      serviceA.reserve(tenantId, eventId, reserveDto('race-a')),
      serviceB.reserve(tenantId, eventId, reserveDto('race-b')),
    ]);
    expect(
      outcomes.filter((outcome) => outcome.status === 'fulfilled'),
    ).toHaveLength(1);
    const [original, activeAttempts, activeReservations, mutations] =
      await Promise.all([
        clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
        clientA.eventReschedule.count({
          where: { tenantId, status: EventRescheduleStatus.PENDING },
        }),
        clientA.event.count({
          where: {
            tenantId,
            status: 'reserved',
            startsAt: new Date(targetIso),
          },
        }),
        clientA.eventMutation.count({ where: { tenantId } }),
      ]);
    expect(original.version).toBe(2);
    expect(activeAttempts).toBe(1);
    expect(activeReservations).toBe(1);
    expect(mutations).toBe(1);
  });

  it('keeps both originals coherent when two patients race for one target', async () => {
    const secondContact = await clientA.contact.create({
      data: { tenantId, name: 'Outro paciente' },
    });
    const secondConversation = await clientA.conversation.create({
      data: {
        tenantId,
        contactId: secondContact.id,
        channel: 'WHATSAPP',
      },
    });
    const secondStart = new Date(Date.parse(targetIso) - 2 * 24 * 60 * 60_000);
    const secondEvent = await clientA.event.create({
      data: {
        tenantId,
        contactId: secondContact.id,
        professionalId,
        title: 'Outra consulta',
        startsAt: secondStart,
        endsAt: new Date(secondStart.getTime() + 30 * 60_000),
      },
    });
    const secondLock = await locks.acquire(tenantId, secondConversation.id, {
      waitMs: 500,
      ttlMs: 30_000,
    });
    if (!secondLock) throw new Error('second lock unavailable');
    try {
      const outcomes = await Promise.allSettled([
        serviceA.reserve(tenantId, eventId, reserveDto('slot-race-a')),
        serviceB.reserve(tenantId, secondEvent.id, {
          ...reserveDto('slot-race-b'),
          conversationId: secondConversation.id,
          lockToken: secondLock.token,
        }),
      ]);
      expect(
        outcomes.filter((outcome) => outcome.status === 'fulfilled'),
      ).toHaveLength(1);
      const rows = await clientA.event.findMany({
        where: { id: { in: [eventId, secondEvent.id] } },
        select: { version: true, status: true },
      });
      expect(rows.filter((row) => row.version === 2)).toHaveLength(1);
      expect(rows.filter((row) => row.version === 1)).toHaveLength(1);
      expect(rows.every((row) => row.status === 'scheduled')).toBe(true);
    } finally {
      await locks.release(secondLock);
    }
  });

  it('decline and expiry release only the replacement hold', async () => {
    const declined = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('decline-hold'),
    );
    await serviceA.release(
      tenantId,
      eventId,
      declined.id,
      settleDto(declined.eventVersion, declined.reservationVersion, 'decline'),
    );
    let original = await clientA.event.findUniqueOrThrow({
      where: { id: eventId },
    });
    let reservation = await clientA.event.findUniqueOrThrow({
      where: { id: declined.reservationId },
    });
    expect(original.status).toBe('scheduled');
    expect(original.version).toBe(2);
    expect(reservation.status).toBe('cancelled');

    const nextTarget = new Date(Date.parse(targetIso) + 30 * 60_000);
    targetIso = nextTarget.toISOString();
    offered = [targetIso];
    const expiring = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('expiry-hold', 2),
    );
    await clientA.$transaction([
      clientA.eventReschedule.update({
        where: { id: expiring.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      }),
      clientA.event.update({
        where: { id: expiring.reservationId },
        data: { reservedUntil: new Date(Date.now() - 1_000) },
      }),
    ]);
    expect(await serviceB.expireDue()).toBeGreaterThanOrEqual(1);
    [original, reservation] = await Promise.all([
      clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
      clientA.event.findUniqueOrThrow({
        where: { id: expiring.reservationId },
      }),
    ]);
    expect(original.status).toBe('scheduled');
    expect(original.version).toBe(3);
    expect(reservation.status).toBe('cancelled');
    expect(
      await clientA.eventReschedule.findUniqueOrThrow({
        where: { id: expiring.id },
      }),
    ).toMatchObject({ status: EventRescheduleStatus.EXPIRED });
  });

  it('preserves the durable reference when release compensation fails', async () => {
    const held = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('release-failure-hold'),
    );
    await clientA.event.update({
      where: { id: held.reservationId },
      data: { version: { increment: 1 } },
    });
    await expect(
      serviceA.release(
        tenantId,
        eventId,
        held.id,
        settleDto(held.eventVersion, held.reservationVersion, 'stale-release'),
      ),
    ).rejects.toBeInstanceOf(EventVersionConflictError);

    const [attempt, reservation, ledger] = await Promise.all([
      clientA.eventReschedule.findUniqueOrThrow({ where: { id: held.id } }),
      clientA.event.findUniqueOrThrow({
        where: { id: held.reservationId },
      }),
      clientA.eventMutation.findUnique({
        where: {
          tenantId_idempotencyKey: {
            tenantId,
            idempotencyKey: 'stale-release',
          },
        },
      }),
    ]);
    expect(attempt.status).toBe(EventRescheduleStatus.PENDING);
    expect(attempt.reservationEventId).toBe(held.reservationId);
    expect(reservation.status).toBe('reserved');
    expect(ledger).toBeNull();

    await clientA.$transaction([
      clientA.eventReschedule.update({
        where: { id: held.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      }),
      clientA.event.update({
        where: { id: held.reservationId },
        data: { reservedUntil: new Date(Date.now() - 1_000) },
      }),
    ]);
    await serviceB.expireDue();
    expect(
      await clientA.event.findUniqueOrThrow({
        where: { id: held.reservationId },
      }),
    ).toMatchObject({ status: 'cancelled' });
  });

  it('does not settle expiry when the replacement cannot be safely released', async () => {
    const held = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('invalid-expiry-hold'),
    );
    await clientA.$transaction([
      clientA.eventReschedule.update({
        where: { id: held.id },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      }),
      clientA.event.update({
        where: { id: held.reservationId },
        data: {
          status: 'scheduled',
          reservedUntil: new Date(Date.now() - 1_000),
        },
      }),
    ]);

    let expiryError: unknown;
    try {
      await serviceB.expireDue();
    } catch (error: unknown) {
      expiryError = error;
    }
    expect(expiryError).toBeInstanceOf(RescheduleConflictError);
    expect(
      (expiryError as RescheduleConflictError).getResponse(),
    ).toMatchObject({
      code: 'RESCHEDULE_RESERVATION_LOST',
    });

    const [attempt, replacement] = await Promise.all([
      clientA.eventReschedule.findUniqueOrThrow({
        where: { id: held.id },
      }),
      clientA.event.findUniqueOrThrow({
        where: { id: held.reservationId },
      }),
    ]);
    expect(attempt).toMatchObject({
      status: EventRescheduleStatus.PENDING,
      reservationEventId: held.reservationId,
    });
    expect(replacement.status).toBe('scheduled');
  });

  it('verifies Google before atomically settling a connected reschedule', async () => {
    calendarMirror = true;
    const originalBefore = await clientA.event.findUniqueOrThrow({
      where: { id: eventId },
    });
    const googleEventId = deterministicGoogleEventId(eventId);
    remoteEvents.set(googleEventId, {
      startsAt: originalBefore.startsAt.toISOString(),
      endsAt: originalBefore.endsAt!.toISOString(),
      status: 'confirmed',
      platformEventId: eventId,
    });
    const held = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('calendar-hold'),
    );
    await serviceA.confirm(
      tenantId,
      eventId,
      held.id,
      settleDto(held.eventVersion, held.reservationVersion, 'calendar-confirm'),
    );
    const [original, attempt, obsoleteCommand] = await Promise.all([
      clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
      clientA.calendarMutationAttempt.findFirstOrThrow({
        where: { tenantId, eventId, operation: 'UPDATE' },
      }),
      clientA.calendarOutboxCommand.findFirst({ where: { tenantId, eventId } }),
    ]);
    expect(calendar.updateGoogleEvent).toHaveBeenCalledTimes(1);
    expect(remoteEvents.get(googleEventId)?.startsAt).toBe(targetIso);
    expect(original.startsAt.toISOString()).toBe(targetIso);
    expect(original.calendarSyncStatus).toBe('SYNCED');
    expect(original.calendarSyncVersion).toBe(1);
    expect(original.calendarSyncedVersion).toBe(1);
    expect(original.calendarEventId).toBe(googleEventId);
    expect(attempt.status).toBe('COMMITTED');
    expect(obsoleteCommand).toBeNull();
  });

  it('restores Google and preserves the local hold after an ambiguous provider failure', async () => {
    calendarMirror = true;
    const originalBefore = await clientA.event.findUniqueOrThrow({
      where: { id: eventId },
    });
    const googleEventId = deterministicGoogleEventId(eventId);
    remoteEvents.set(googleEventId, {
      startsAt: originalBefore.startsAt.toISOString(),
      endsAt: originalBefore.endsAt!.toISOString(),
      status: 'confirmed',
      platformEventId: eventId,
    });
    const held = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('rollback-hold'),
    );
    failNextGoogleUpdateAfterApply = true;
    await expect(
      serviceA.confirm(
        tenantId,
        eventId,
        held.id,
        settleDto(
          held.eventVersion,
          held.reservationVersion,
          'rollback-confirm',
        ),
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    const [original, reservation, attempt, mutation] = await Promise.all([
      clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
      clientA.event.findUniqueOrThrow({
        where: { id: held.reservationId },
      }),
      clientA.eventReschedule.findUniqueOrThrow({ where: { id: held.id } }),
      clientA.eventMutation.findUnique({
        where: {
          tenantId_idempotencyKey: {
            tenantId,
            idempotencyKey: 'rollback-confirm',
          },
        },
      }),
    ]);
    expect(original.startsAt).toEqual(originalBefore.startsAt);
    expect(original.version).toBe(held.eventVersion);
    expect(reservation.status).toBe('reserved');
    expect(attempt.status).toBe(EventRescheduleStatus.PENDING);
    expect(mutation).toBeNull();
    expect(remoteEvents.get(googleEventId)?.startsAt).toBe(
      originalBefore.startsAt.toISOString(),
    );
    const providerAttempt =
      await clientA.calendarMutationAttempt.findFirstOrThrow({
        where: { tenantId, eventId, operation: 'UPDATE' },
      });
    expect(providerAttempt.status).toBe('FAILED');
    expect(providerAttempt.lastErrorCode).toBe('GOOGLE_UPDATE_COMPENSATED');
  });

  it('rejects an idempotency key reused with a different target', async () => {
    await serviceA.reserve(tenantId, eventId, reserveDto('reused-reserve-key'));
    const otherTarget = new Date(Date.parse(targetIso) + 30 * 60_000);
    offered = [targetIso, otherTarget.toISOString()];
    let reuseError: unknown;
    try {
      await serviceB.reserve(tenantId, eventId, {
        ...reserveDto('reused-reserve-key'),
        startsAt: otherTarget.toISOString(),
      });
    } catch (error: unknown) {
      reuseError = error;
    }
    expect(reuseError).toBeInstanceOf(IdempotencyKeyReusedError);
    expect(
      (reuseError as IdempotencyKeyReusedError).getResponse(),
    ).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await clientA.eventMutation.count({ where: { tenantId } })).toBe(1);
  });

  it('settles a simultaneous confirm/decline exactly once', async () => {
    const held = await serviceA.reserve(
      tenantId,
      eventId,
      reserveDto('settlement-race-hold'),
    );
    const outcomes = await Promise.allSettled([
      serviceA.confirm(
        tenantId,
        eventId,
        held.id,
        settleDto(
          held.eventVersion,
          held.reservationVersion,
          'settlement-confirm',
        ),
      ),
      serviceB.release(
        tenantId,
        eventId,
        held.id,
        settleDto(
          held.eventVersion,
          held.reservationVersion,
          'settlement-release',
        ),
      ),
    ]);
    expect(
      outcomes.filter((outcome) => outcome.status === 'fulfilled'),
    ).toHaveLength(1);
    const [attempt, reservation] = await Promise.all([
      clientA.eventReschedule.findUniqueOrThrow({ where: { id: held.id } }),
      clientA.event.findUniqueOrThrow({
        where: { id: held.reservationId },
      }),
    ]);
    expect([
      EventRescheduleStatus.CONFIRMED,
      EventRescheduleStatus.DECLINED,
    ]).toContain(attempt.status);
    expect(reservation.status).toBe('cancelled');
    expect(await clientA.eventMutation.count({ where: { tenantId } })).toBe(2);
  });

  it('rejects an expired Redis owner before any PostgreSQL mutation', async () => {
    const stale = lock;
    await locks.release(stale);
    const replacement = await locks.acquire(tenantId, conversationId, {
      waitMs: 500,
      ttlMs: 30_000,
    });
    if (!replacement) throw new Error('replacement lock unavailable');
    lock = replacement;

    await expect(
      serviceA.reserve(tenantId, eventId, {
        ...reserveDto('stale-lock'),
        lockToken: stale.token,
      }),
    ).rejects.toBeInstanceOf(ConversationLockLostError);
    expect(
      await clientA.event.findUniqueOrThrow({ where: { id: eventId } }),
    ).toMatchObject({ version: 1, status: 'scheduled' });
    expect(await clientA.eventMutation.count({ where: { tenantId } })).toBe(0);
  });
});
