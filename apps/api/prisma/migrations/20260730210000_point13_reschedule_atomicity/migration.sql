-- Point 13: durable replacement holds, monotonic Event versions and
-- persistent idempotency for reschedule transitions.

CREATE TYPE "EventRescheduleStatus" AS ENUM (
  'PENDING',
  'CONFIRMED',
  'DECLINED',
  'EXPIRED',
  'CONFLICT'
);

CREATE TYPE "EventMutationOperation" AS ENUM (
  'RESCHEDULE_RESERVE',
  'RESCHEDULE_CONFIRM',
  'RESCHEDULE_RELEASE'
);

ALTER TABLE "events"
  ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "event_reschedules" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "originalEventId" UUID NOT NULL,
  "reservationEventId" UUID NOT NULL,
  "status" "EventRescheduleStatus" NOT NULL DEFAULT 'PENDING',
  "originalEventVersion" INTEGER NOT NULL,
  "reservationEventVersion" INTEGER NOT NULL DEFAULT 1,
  "newStartsAt" TIMESTAMP(3) NOT NULL,
  "newEndsAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "event_reschedules_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "event_mutations" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "eventId" UUID NOT NULL,
  "rescheduleId" UUID,
  "idempotencyKey" VARCHAR(200) NOT NULL,
  "operation" "EventMutationOperation" NOT NULL,
  "requestHash" VARCHAR(64) NOT NULL,
  "responseSnapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "event_mutations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "event_reschedules_reservationEventId_key"
  ON "event_reschedules"("reservationEventId");

CREATE UNIQUE INDEX "event_reschedules_one_pending_per_original"
  ON "event_reschedules"("tenantId", "originalEventId")
  WHERE "status" = 'PENDING';

CREATE INDEX "event_reschedules_tenantId_status_expiresAt_idx"
  ON "event_reschedules"("tenantId", "status", "expiresAt");

CREATE INDEX "event_reschedules_originalEventId_status_idx"
  ON "event_reschedules"("originalEventId", "status");

CREATE UNIQUE INDEX "event_mutations_tenant_key"
  ON "event_mutations"("tenantId", "idempotencyKey");

CREATE INDEX "event_mutations_eventId_createdAt_idx"
  ON "event_mutations"("eventId", "createdAt");

CREATE INDEX "event_mutations_rescheduleId_createdAt_idx"
  ON "event_mutations"("rescheduleId", "createdAt");

ALTER TABLE "event_reschedules"
  ADD CONSTRAINT "event_reschedules_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "event_reschedules"
  ADD CONSTRAINT "event_reschedules_originalEventId_fkey"
  FOREIGN KEY ("originalEventId") REFERENCES "events"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "event_reschedules"
  ADD CONSTRAINT "event_reschedules_reservationEventId_fkey"
  FOREIGN KEY ("reservationEventId") REFERENCES "events"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "event_mutations"
  ADD CONSTRAINT "event_mutations_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "event_mutations"
  ADD CONSTRAINT "event_mutations_eventId_fkey"
  FOREIGN KEY ("eventId") REFERENCES "events"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "event_mutations"
  ADD CONSTRAINT "event_mutations_rescheduleId_fkey"
  FOREIGN KEY ("rescheduleId") REFERENCES "event_reschedules"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
