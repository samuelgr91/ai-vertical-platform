/**
 * Point 12 — transactional Calendar consistency against REAL PostgreSQL.
 *
 * Google is an in-memory deterministic double: no OAuth credential or external
 * request is used. Two independent Prisma clients emulate separate worker
 * instances and contend through the same outbox table.
 */
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'node:crypto';
import {
  CalendarCommandOperation,
  CalendarConflictStatus,
  CalendarConflictType,
  CalendarOutboxStatus,
  CalendarSyncStatus,
} from '../src/generated/prisma/enums';
import { PrismaClient } from '../src/generated/prisma/client';
import { CalendarConflictService } from '../src/calendar-consistency/calendar-conflict.service';
import { CalendarOutboxProcessor } from '../src/calendar-consistency/calendar-outbox.processor';
import { CalendarReconciliationService } from '../src/calendar-consistency/calendar-reconciliation.service';
import { deterministicGoogleEventId } from '../src/calendar-consistency/calendar-consistency.helpers';
import type { CalendarService } from '../src/calendar/calendar.service';
import { GoogleCalendarSyncError } from '../src/calendar/calendar.service';
import { EventsService } from '../src/events/events.service';
import type { PrismaService } from '../src/prisma/prisma.service';

const DATABASE_URL = process.env.DATABASE_URL;
const SLOT_A = '2035-07-16T13:00:00.000Z'; // 10:00 BRT
const SLOT_B = '2035-07-16T13:30:00.000Z';
const SLOT_C = '2035-07-16T14:00:00.000Z';

function makeClient(): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: DATABASE_URL }),
  });
}

function makeConfig(): ConfigService {
  const values: Record<string, string> = {
    CALENDAR_OUTBOX_BATCH_SIZE: '10',
    CALENDAR_OUTBOX_LEASE_MS: '60000',
    CALENDAR_OUTBOX_MAX_ATTEMPTS: '8',
    CALENDAR_RECONCILIATION_BATCH_SIZE: '25',
    CALENDAR_RECONCILIATION_STALE_MS: '1',
  };
  return {
    get: (key: string, fallback?: string) => values[key] ?? fallback,
  } as unknown as ConfigService;
}

interface RemoteEvent {
  id: string;
  startsAt: string;
  status: string;
  title: string;
  htmlLink: string;
}

class DeterministicCalendarDouble {
  readonly remote = new Map<string, RemoteEvent>();
  readonly getCalls: Array<{ tenantId: string; eventId: string }> = [];
  createAttempts = 0;
  updateAttempts = 0;
  deleteAttempts = 0;
  freeSlots = [SLOT_A, SLOT_B, SLOT_C];

  async shouldMirrorToGoogle(): Promise<boolean> {
    return true;
  }

  async getProvider(): Promise<'google'> {
    return 'google';
  }

  async professionalHasGoogleCalendar(): Promise<boolean> {
    return true;
  }

  async createGoogleEvent(
    _tenantId: string,
    input: {
      title: string;
      startsAt: string;
      externalId?: string;
    },
  ): Promise<{ googleEventId: string; htmlLink: string }> {
    this.createAttempts += 1;
    if (!input.externalId) throw new Error('externalId required');
    const existing = this.remote.get(input.externalId);
    if (existing) {
      return {
        googleEventId: existing.id,
        htmlLink: existing.htmlLink,
      };
    }
    const remote: RemoteEvent = {
      id: input.externalId,
      title: input.title,
      startsAt: input.startsAt,
      status: 'confirmed',
      htmlLink: `https://calendar.test/${input.externalId}`,
    };
    this.remote.set(input.externalId, remote);
    return { googleEventId: remote.id, htmlLink: remote.htmlLink };
  }

  async updateGoogleEvent(
    _tenantId: string,
    eventId: string,
    patch: { title?: string; startsAt?: string },
  ): Promise<void> {
    this.updateAttempts += 1;
    const existing = this.remote.get(eventId);
    if (!existing) {
      throw new GoogleCalendarSyncError('update', 'missing', 404, false);
    }
    this.remote.set(eventId, {
      ...existing,
      ...(patch.title ? { title: patch.title } : {}),
      ...(patch.startsAt ? { startsAt: patch.startsAt } : {}),
    });
  }

  async deleteGoogleEvent(_tenantId: string, eventId: string): Promise<void> {
    this.deleteAttempts += 1;
    this.remote.delete(eventId);
  }

  async getGoogleEvent(
    tenantId: string,
    eventId: string,
  ): Promise<{ startsAt: string; status: string } | null> {
    this.getCalls.push({ tenantId, eventId });
    const event = this.remote.get(eventId);
    return event ? { startsAt: event.startsAt, status: event.status } : null;
  }

  async getAvailableSlotsFor(): Promise<string[]> {
    return [...this.freeSlots];
  }
}

function buildServices(
  client: PrismaClient,
  calendar: DeterministicCalendarDouble,
) {
  const prisma = client as unknown as PrismaService;
  const conflicts = new CalendarConflictService(prisma);
  const reconciliation = new CalendarReconciliationService(
    prisma,
    calendar as unknown as CalendarService,
    conflicts,
    makeConfig(),
  );
  return {
    events: new EventsService(
      prisma,
      calendar as unknown as CalendarService,
      reconciliation,
    ),
    outbox: new CalendarOutboxProcessor(
      prisma,
      calendar as unknown as CalendarService,
      conflicts,
      makeConfig(),
    ),
    reconciliation,
  };
}

describe('Point 12 — real PostgreSQL Calendar outbox and reconciliation', () => {
  let clientA: PrismaClient;
  let clientB: PrismaClient;
  let calendar: DeterministicCalendarDouble;
  let servicesA: ReturnType<typeof buildServices>;
  let servicesB: ReturnType<typeof buildServices>;
  let tenantId: string;
  let contactId: string;
  let professionalId: string;

  beforeAll(async () => {
    if (!DATABASE_URL) {
      throw new Error('DATABASE_URL required for Point 12 integration');
    }
    clientA = makeClient();
    clientB = makeClient();
    await clientA.$connect();
    await clientB.$connect();
  });

  afterAll(async () => {
    await clientA.$disconnect();
    await clientB.$disconnect();
  });

  beforeEach(async () => {
    calendar = new DeterministicCalendarDouble();
    servicesA = buildServices(clientA, calendar);
    servicesB = buildServices(clientB, calendar);
    const suffix = randomUUID().slice(0, 8);
    const tenant = await clientA.tenant.create({
      data: {
        name: `point12-${suffix}`,
        slug: `point12-${suffix}`,
        vertical: 'HEALTHCARE',
      },
    });
    tenantId = tenant.id;
    const contact = await clientA.contact.create({
      data: { tenantId, name: 'Paciente Point 12' },
    });
    contactId = contact.id;
    const professional = await clientA.professional.create({
      data: {
        tenantId,
        name: 'Profissional Point 12',
        slotDurationMins: 30,
      },
    });
    professionalId = professional.id;
  });

  afterEach(async () => {
    await clientA.tenant.deleteMany({ where: { id: tenantId } });
  });

  async function createScheduled(startsAt = SLOT_A) {
    return servicesA.events.create(tenantId, {
      title: 'Consulta Point 12',
      startsAt,
      endsAt: new Date(Date.parse(startsAt) + 30 * 60_000).toISOString(),
      contactId,
      professionalId,
    });
  }

  it('commits domain row + outbox atomically and survives a worker restart', async () => {
    const created = await createScheduled();
    const before = await clientA.event.findUniqueOrThrow({
      where: { id: created.id },
    });
    const commandsBefore = await clientA.calendarOutboxCommand.findMany({
      where: { tenantId, eventId: created.id },
    });
    expect(before).toMatchObject({
      status: 'scheduled',
      calendarSyncStatus: CalendarSyncStatus.PENDING,
      calendarSyncVersion: 1,
      calendarSyncedVersion: 0,
    });
    expect(commandsBefore).toHaveLength(1);
    expect(commandsBefore[0]).toMatchObject({
      aggregateVersion: 1,
      status: CalendarOutboxStatus.PENDING,
    });

    // A new service instance represents a process restart.
    expect(await servicesB.outbox.drainOnce(tenantId)).toBe(1);

    const after = await clientB.event.findUniqueOrThrow({
      where: { id: created.id },
    });
    const commandAfter = await clientB.calendarOutboxCommand.findFirstOrThrow({
      where: { tenantId, eventId: created.id },
    });
    expect(after).toMatchObject({
      calendarSyncStatus: CalendarSyncStatus.SYNCED,
      calendarSyncVersion: 1,
      calendarSyncedVersion: 1,
      calendarEventId: deterministicGoogleEventId(created.id),
    });
    expect(commandAfter.status).toBe(CalendarOutboxStatus.COMPLETED);
    expect(calendar.remote.size).toBe(1);
  });

  it('rolls back the domain mutation when the outbox insert fails', async () => {
    const failingPrisma = {
      professional: clientA.professional,
      event: clientA.event,
      $transaction: (callback: (tx: unknown) => unknown) =>
        clientA.$transaction((tx) =>
          callback({
            event: tx.event,
            calendarOutboxCommand: {
              create: () =>
                Promise.reject(new Error('simulated outbox insert failure')),
            },
          }),
        ),
    };
    const service = new EventsService(
      failingPrisma as unknown as PrismaService,
      calendar as unknown as CalendarService,
      servicesA.reconciliation,
    );

    await expect(
      service.create(tenantId, {
        title: 'Must roll back',
        startsAt: SLOT_C,
        contactId,
        professionalId,
      }),
    ).rejects.toThrow('simulated outbox insert failure');

    expect(
      await clientA.event.count({
        where: { tenantId, title: 'Must roll back' },
      }),
    ).toBe(0);
    expect(
      await clientA.calendarOutboxCommand.count({ where: { tenantId } }),
    ).toBe(0);
  });

  it('recovers a crash before the external call from the expired PostgreSQL lease', async () => {
    const created = await createScheduled();
    const claimed = await servicesA.outbox.claimNext(
      'dead-worker-before-call',
      tenantId,
    );
    expect(claimed?.eventId).toBe(created.id);
    expect(calendar.createAttempts).toBe(0);
    await clientA.calendarOutboxCommand.update({
      where: { id: claimed!.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1_000) },
    });

    expect(await servicesB.outbox.drainOnce(tenantId)).toBe(1);
    expect(calendar.createAttempts).toBe(1);
    expect(calendar.remote.size).toBe(1);
    const stored = await clientA.event.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored.calendarSyncStatus).toBe(CalendarSyncStatus.SYNCED);
  });

  it('recovers a crash after the external call without creating a duplicate', async () => {
    const created = await createScheduled();
    const claimed = await servicesA.outbox.claimNext(
      'dead-worker-after-call',
      tenantId,
    );
    const externalId = deterministicGoogleEventId(created.id);
    calendar.remote.set(externalId, {
      id: externalId,
      title: 'Consulta Point 12',
      startsAt: SLOT_A,
      status: 'confirmed',
      htmlLink: `https://calendar.test/${externalId}`,
    });
    await clientA.calendarOutboxCommand.update({
      where: { id: claimed!.id },
      data: { leaseExpiresAt: new Date(Date.now() - 1_000) },
    });

    expect(await servicesB.outbox.drainOnce(tenantId)).toBe(1);

    expect(calendar.createAttempts).toBe(1);
    expect(calendar.remote.size).toBe(1);
    const commandAfter = await clientA.calendarOutboxCommand.findUniqueOrThrow({
      where: { id: claimed!.id },
    });
    expect(commandAfter.status).toBe(CalendarOutboxStatus.COMPLETED);
  });

  it('allows exactly one of two worker instances to apply the same command', async () => {
    const created = await createScheduled();
    const results = await Promise.all([
      servicesA.outbox.drainOnce(tenantId),
      servicesB.outbox.drainOnce(tenantId),
    ]);

    expect(results.sort()).toEqual([0, 1]);
    expect(calendar.createAttempts).toBe(1);
    expect(calendar.remote.size).toBe(1);
    const commands = await clientA.calendarOutboxCommand.findMany({
      where: { tenantId, eventId: created.id },
    });
    expect(commands).toHaveLength(1);
    expect(commands[0].attemptCount).toBe(1);
    expect(commands[0].status).toBe(CalendarOutboxStatus.COMPLETED);
  });

  it('processes generations in order when UPDATE is committed before CREATE runs', async () => {
    const created = await createScheduled();
    await servicesA.events.update(tenantId, created.id, {
      startsAt: SLOT_B,
      endsAt: new Date(Date.parse(SLOT_B) + 30 * 60_000).toISOString(),
    });
    const before = await clientA.calendarOutboxCommand.findMany({
      where: { tenantId, eventId: created.id },
      orderBy: { aggregateVersion: 'asc' },
    });
    expect(before.map((row) => row.aggregateVersion)).toEqual([1, 2]);

    expect(await servicesA.outbox.drainOnce(tenantId)).toBe(1);
    const middle = await clientA.calendarOutboxCommand.findMany({
      where: { tenantId, eventId: created.id },
      orderBy: { aggregateVersion: 'asc' },
    });
    expect(middle.map((row) => row.status)).toEqual([
      CalendarOutboxStatus.COMPLETED,
      CalendarOutboxStatus.PENDING,
    ]);

    expect(await servicesB.outbox.drainOnce(tenantId)).toBe(1);
    const externalId = deterministicGoogleEventId(created.id);
    expect(calendar.remote.get(externalId)?.startsAt).toBe(SLOT_B);
    expect(calendar.createAttempts).toBe(1);
    expect(calendar.updateAttempts).toBe(1);
    const stored = await clientA.event.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored).toMatchObject({
      calendarSyncVersion: 2,
      calendarSyncedVersion: 2,
      calendarSyncStatus: CalendarSyncStatus.SYNCED,
    });
  });

  it('uses the same outbox contract for reservation confirmation and cancellation', async () => {
    const reserved = await servicesA.events.reserve(tenantId, {
      title: 'Reserva Point 12',
      startsAt: SLOT_A,
      contactId,
      professionalId,
    });
    expect(
      await clientA.calendarOutboxCommand.count({
        where: { tenantId, eventId: reserved.id },
      }),
    ).toBe(0);

    const confirmed = await servicesA.events.confirmReservation(
      tenantId,
      reserved.id,
    );
    expect(confirmed).toMatchObject({
      status: 'scheduled',
      calendarSyncStatus: CalendarSyncStatus.PENDING,
      calendarSyncVersion: 1,
    });
    await servicesA.outbox.drainOnce(tenantId);
    expect(calendar.remote.has(deterministicGoogleEventId(reserved.id))).toBe(
      true,
    );

    await servicesA.events.remove(tenantId, reserved.id);
    const pendingDelete = await clientA.event.findUniqueOrThrow({
      where: { id: reserved.id },
    });
    expect(pendingDelete).toMatchObject({
      status: 'cancelled',
      calendarSyncStatus: CalendarSyncStatus.PENDING,
      calendarSyncVersion: 2,
      calendarSyncedVersion: 1,
    });
    const commandCountBeforeReplay = await clientA.calendarOutboxCommand.count({
      where: { tenantId, eventId: reserved.id },
    });
    await servicesB.events.remove(tenantId, reserved.id);
    const afterReplay = await clientA.event.findUniqueOrThrow({
      where: { id: reserved.id },
    });
    expect(afterReplay.calendarSyncVersion).toBe(2);
    expect(
      await clientA.calendarOutboxCommand.count({
        where: { tenantId, eventId: reserved.id },
      }),
    ).toBe(commandCountBeforeReplay);

    await servicesB.outbox.drainOnce(tenantId);
    expect(calendar.remote.has(deterministicGoogleEventId(reserved.id))).toBe(
      false,
    );
    const final = await clientA.event.findUniqueOrThrow({
      where: { id: reserved.id },
    });
    expect(final).toMatchObject({
      status: 'cancelled',
      calendarSyncStatus: CalendarSyncStatus.SYNCED,
      calendarSyncVersion: 2,
      calendarSyncedVersion: 2,
    });
    expect(calendar.deleteAttempts).toBe(1);
  });

  it('coalesces legacy equivalent delete generations into one provider call', async () => {
    const created = await createScheduled();
    await servicesA.outbox.drainOnce(tenantId);
    const externalId = deterministicGoogleEventId(created.id);
    expect(calendar.remote.has(externalId)).toBe(true);

    await clientA.$transaction(async (tx) => {
      await tx.event.update({
        where: { id: created.id },
        data: {
          status: 'cancelled',
          calendarSyncStatus: CalendarSyncStatus.PENDING,
          calendarSyncVersion: 4,
        },
      });
      await tx.calendarOutboxCommand.createMany({
        data: [2, 3, 4].map((version) => ({
          tenantId,
          eventId: created.id,
          operation: CalendarCommandOperation.DELETE,
          aggregateVersion: version,
          idempotencyKey: `legacy-delete:${created.id}:${version}`,
        })),
      });
    });

    expect(await servicesB.outbox.drainOnce(tenantId)).toBe(1);
    expect(calendar.remote.has(externalId)).toBe(false);
    expect(calendar.deleteAttempts).toBe(1);
    const commands = await clientA.calendarOutboxCommand.findMany({
      where: { tenantId, eventId: created.id },
      orderBy: { aggregateVersion: 'asc' },
    });
    expect(commands.map((command) => command.status)).toEqual([
      CalendarOutboxStatus.COMPLETED,
      CalendarOutboxStatus.COMPLETED,
      CalendarOutboxStatus.COMPLETED,
      CalendarOutboxStatus.COMPLETED,
    ]);
    const stored = await clientA.event.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored).toMatchObject({
      status: 'cancelled',
      calendarSyncStatus: CalendarSyncStatus.SYNCED,
      calendarSyncVersion: 4,
      calendarSyncedVersion: 4,
    });
  });

  it('detects manual deletion, records conflict and never advertises the local slot', async () => {
    const created = await createScheduled();
    await servicesA.outbox.drainOnce(tenantId);
    calendar.remote.delete(deterministicGoogleEventId(created.id));

    await servicesB.reconciliation.reconcileTenantEvents(tenantId, [
      created.id,
    ]);

    const stored = await clientA.event.findUniqueOrThrow({
      where: { id: created.id },
    });
    const conflict = await clientA.calendarSyncConflict.findFirstOrThrow({
      where: { tenantId, eventId: created.id },
    });
    expect(stored.status).toBe('scheduled');
    expect(stored.calendarSyncStatus).toBe(CalendarSyncStatus.CONFLICT);
    expect(conflict).toMatchObject({
      type: CalendarConflictType.REMOTE_MISSING,
      status: CalendarConflictStatus.OPEN,
    });
    const slots = await servicesA.events.getAvailableSlots(
      tenantId,
      '2035-07-16',
      professionalId,
    );
    expect(slots).not.toContain(SLOT_A);
  });

  it('converges a safe manual time move and retains an audited resolved record', async () => {
    const created = await createScheduled();
    await servicesA.outbox.drainOnce(tenantId);
    const externalId = deterministicGoogleEventId(created.id);
    calendar.remote.get(externalId)!.startsAt = SLOT_C;

    await servicesB.reconciliation.reconcileTenantEvents(tenantId, [
      created.id,
    ]);

    const stored = await clientA.event.findUniqueOrThrow({
      where: { id: created.id },
    });
    const conflict = await clientA.calendarSyncConflict.findFirstOrThrow({
      where: { tenantId, eventId: created.id },
    });
    expect(stored).toMatchObject({
      startsAt: new Date(SLOT_C),
      endsAt: new Date(Date.parse(SLOT_C) + 30 * 60_000),
      calendarSyncStatus: CalendarSyncStatus.SYNCED,
      calendarSyncVersion: 2,
      calendarSyncedVersion: 2,
    });
    expect(conflict).toMatchObject({
      type: CalendarConflictType.REMOTE_TIME_CHANGED,
      status: CalendarConflictStatus.RESOLVED,
    });
  });

  it('records a manual move collision without freeing either PostgreSQL slot', async () => {
    const first = await createScheduled(SLOT_A);
    await servicesA.outbox.drainOnce(tenantId);
    const second = await createScheduled(SLOT_B);
    await servicesA.outbox.drainOnce(tenantId);
    calendar.remote.get(deterministicGoogleEventId(first.id))!.startsAt =
      SLOT_B;

    await servicesB.reconciliation.reconcileTenantEvents(tenantId, [first.id]);

    const rows = await clientA.event.findMany({
      where: { id: { in: [first.id, second.id] } },
      orderBy: { startsAt: 'asc' },
    });
    expect(rows.map((row) => row.startsAt.toISOString())).toEqual([
      SLOT_A,
      SLOT_B,
    ]);
    expect(rows[0].calendarSyncStatus).toBe(CalendarSyncStatus.CONFLICT);
    const conflict = await clientA.calendarSyncConflict.findFirstOrThrow({
      where: { tenantId, eventId: first.id },
    });
    expect(conflict.type).toBe(CalendarConflictType.SLOT_COLLISION);
    const slots = await servicesA.events.getAvailableSlots(
      tenantId,
      '2035-07-16',
      professionalId,
    );
    expect(slots).not.toContain(SLOT_A);
    expect(slots).not.toContain(SLOT_B);
  });

  it('keeps reconciliation tenant-scoped even when foreign ids are supplied', async () => {
    const own = await createScheduled();
    await servicesA.outbox.drainOnce(tenantId);

    const suffix = randomUUID().slice(0, 8);
    const otherTenant = await clientA.tenant.create({
      data: {
        name: `point12-other-${suffix}`,
        slug: `point12-other-${suffix}`,
        vertical: 'HEALTHCARE',
      },
    });
    try {
      const otherEvent = await clientA.event.create({
        data: {
          tenantId: otherTenant.id,
          title: 'Outro tenant',
          startsAt: new Date(SLOT_B),
          status: 'scheduled',
          calendarSyncStatus: CalendarSyncStatus.SYNCED,
          calendarSyncVersion: 1,
          calendarSyncedVersion: 1,
          calendarEventId: 'other-google-event',
        },
      });
      calendar.remote.delete(deterministicGoogleEventId(own.id));
      calendar.getCalls.length = 0;

      await servicesB.reconciliation.reconcileTenantEvents(tenantId, [
        own.id,
        otherEvent.id,
      ]);

      expect(calendar.getCalls).toEqual([
        {
          tenantId,
          eventId: deterministicGoogleEventId(own.id),
        },
      ]);
      const untouched = await clientA.event.findUniqueOrThrow({
        where: { id: otherEvent.id },
      });
      expect(untouched.calendarSyncStatus).toBe(CalendarSyncStatus.SYNCED);
      expect(
        await clientA.calendarSyncConflict.count({
          where: { tenantId: otherTenant.id },
        }),
      ).toBe(0);
    } finally {
      await clientA.tenant.delete({ where: { id: otherTenant.id } });
    }
  });
});
