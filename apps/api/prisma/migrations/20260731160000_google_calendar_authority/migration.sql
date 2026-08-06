-- Google Calendar authority: durable incremental sync, privacy-minimised
-- external busy blocks, patient notices and synchronous-write recovery.

CREATE TYPE "GoogleCalendarConnectionStatus" AS ENUM (
  'ACTIVE',
  'REQUIRES_FULL_SYNC',
  'REQUIRES_RECONNECT',
  'ERROR',
  'DISCONNECTED'
);

CREATE TYPE "CalendarRemoteEventSource" AS ENUM ('PLATFORM', 'EXTERNAL');

CREATE TYPE "CalendarPatientNoticeType" AS ENUM (
  'MANUAL_CANCELLATION',
  'MANUAL_RESCHEDULE'
);

CREATE TYPE "CalendarMutationAttemptStatus" AS ENUM (
  'PREPARED',
  'PROVIDER_APPLIED',
  'COMMITTED',
  'COMPENSATION_PENDING',
  'FAILED',
  'CONFLICT'
);

CREATE TABLE "google_calendar_connections" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "professionalId" UUID,
  "calendarId" VARCHAR(1024) NOT NULL,
  "calendarName" VARCHAR(256),
  "connectedEmail" VARCHAR(320),
  "status" "GoogleCalendarConnectionStatus" NOT NULL DEFAULT 'REQUIRES_FULL_SYNC',
  "syncToken" TEXT,
  "fullSyncRequired" BOOLEAN NOT NULL DEFAULT true,
  "lastSyncedAt" TIMESTAMP(3),
  "lastNotificationAt" TIMESTAMP(3),
  "syncRequestedAt" TIMESTAMP(3),
  "syncClaimedAt" TIMESTAMP(3),
  "syncLeaseExpiresAt" TIMESTAMP(3),
  "syncClaimedBy" VARCHAR(100),
  "lastErrorCode" VARCHAR(64),
  "watchChannelId" VARCHAR(128),
  "watchResourceId" VARCHAR(256),
  "watchTokenHash" VARCHAR(64),
  "watchExpiresAt" TIMESTAMP(3),
  "watchRegisteredAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "google_calendar_connections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "google_calendar_connections_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "google_calendar_connections_professionalId_fkey"
    FOREIGN KEY ("professionalId") REFERENCES "professionals"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "google_calendar_connections_watchChannelId_key"
  ON "google_calendar_connections"("watchChannelId");
CREATE UNIQUE INDEX "google_calendar_connections_owner_calendar"
  ON "google_calendar_connections"("tenantId", "professionalId", "calendarId");
CREATE UNIQUE INDEX "google_calendar_connections_one_tenant_default"
  ON "google_calendar_connections"("tenantId")
  WHERE "professionalId" IS NULL AND "status" <> 'DISCONNECTED';
CREATE UNIQUE INDEX "google_calendar_connections_one_professional"
  ON "google_calendar_connections"("tenantId", "professionalId")
  WHERE "professionalId" IS NOT NULL AND "status" <> 'DISCONNECTED';
CREATE INDEX "google_calendar_connections_tenantId_professionalId_idx"
  ON "google_calendar_connections"("tenantId", "professionalId");
CREATE INDEX "google_calendar_connections_status_lastSyncedAt_idx"
  ON "google_calendar_connections"("status", "lastSyncedAt");
CREATE INDEX "google_calendar_connections_watchExpiresAt_idx"
  ON "google_calendar_connections"("watchExpiresAt");

CREATE TABLE "google_calendar_oauth_states" (
  "stateHash" VARCHAR(64) NOT NULL,
  "tenantId" UUID NOT NULL,
  "professionalId" UUID,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "google_calendar_oauth_states_pkey" PRIMARY KEY ("stateHash"),
  CONSTRAINT "google_calendar_oauth_states_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "google_calendar_oauth_states_professionalId_fkey"
    FOREIGN KEY ("professionalId") REFERENCES "professionals"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "google_calendar_oauth_states_expiresAt_idx"
  ON "google_calendar_oauth_states"("expiresAt");

CREATE TABLE "google_calendar_remote_events" (
  "id" UUID NOT NULL,
  "connectionId" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "professionalId" UUID,
  "googleEventId" VARCHAR(1024) NOT NULL,
  "platformEventId" UUID,
  "source" "CalendarRemoteEventSource" NOT NULL,
  "status" VARCHAR(32) NOT NULL,
  "startsAt" TIMESTAMP(3) NOT NULL,
  "endsAt" TIMESTAMP(3) NOT NULL,
  "allDay" BOOLEAN NOT NULL DEFAULT false,
  "blocking" BOOLEAN NOT NULL DEFAULT true,
  "privateEvent" BOOLEAN NOT NULL DEFAULT false,
  "displayTitle" VARCHAR(256) NOT NULL,
  "etag" VARCHAR(256),
  "remoteUpdatedAt" TIMESTAMP(3),
  "deletedAt" TIMESTAMP(3),
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "google_calendar_remote_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "google_calendar_remote_events_connectionId_fkey"
    FOREIGN KEY ("connectionId") REFERENCES "google_calendar_connections"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "google_calendar_remote_events_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "google_calendar_remote_events_professionalId_fkey"
    FOREIGN KEY ("professionalId") REFERENCES "professionals"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "google_calendar_remote_events_positive_interval"
    CHECK ("endsAt" > "startsAt")
);
CREATE UNIQUE INDEX "google_remote_events_connection_event"
  ON "google_calendar_remote_events"("connectionId", "googleEventId");
CREATE INDEX "google_calendar_remote_events_tenantId_professionalId_startsAt_idx"
  ON "google_calendar_remote_events"("tenantId", "professionalId", "startsAt");
CREATE INDEX "google_calendar_remote_events_platformEventId_idx"
  ON "google_calendar_remote_events"("platformEventId");
CREATE INDEX "google_calendar_remote_events_source_deletedAt_startsAt_idx"
  ON "google_calendar_remote_events"("source", "deletedAt", "startsAt");

CREATE TABLE "calendar_patient_notices" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "eventId" UUID NOT NULL,
  "contactId" UUID,
  "professionalId" UUID,
  "type" "CalendarPatientNoticeType" NOT NULL,
  "sourceFingerprint" VARCHAR(64) NOT NULL,
  "previousStartsAt" TIMESTAMP(3),
  "newStartsAt" TIMESTAMP(3),
  "reasonCode" VARCHAR(64) NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "calendar_patient_notices_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "calendar_patient_notices_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "calendar_patient_notices_eventId_fkey"
    FOREIGN KEY ("eventId") REFERENCES "events"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "calendar_patient_notices_contactId_fkey"
    FOREIGN KEY ("contactId") REFERENCES "contacts"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "calendar_patient_notices_professionalId_fkey"
    FOREIGN KEY ("professionalId") REFERENCES "professionals"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "calendar_patient_notices_fingerprint"
  ON "calendar_patient_notices"("tenantId", "sourceFingerprint");
CREATE INDEX "calendar_patient_notices_tenantId_contactId_occurredAt_idx"
  ON "calendar_patient_notices"("tenantId", "contactId", "occurredAt");
CREATE INDEX "calendar_patient_notices_eventId_occurredAt_idx"
  ON "calendar_patient_notices"("eventId", "occurredAt");

CREATE TABLE "calendar_mutation_attempts" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "eventId" UUID NOT NULL,
  "rescheduleId" UUID,
  "attemptKey" VARCHAR(200) NOT NULL,
  "operation" "CalendarCommandOperation" NOT NULL,
  "status" "CalendarMutationAttemptStatus" NOT NULL DEFAULT 'PREPARED',
  "requestHash" VARCHAR(64) NOT NULL,
  "expectedVersion" INTEGER NOT NULL,
  "googleEventId" VARCHAR(1024) NOT NULL,
  "lastErrorCode" VARCHAR(64),
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "calendar_mutation_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "calendar_mutation_attempts_expected_version_positive"
    CHECK ("expectedVersion" > 0),
  CONSTRAINT "calendar_mutation_attempts_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "calendar_mutation_attempts_eventId_fkey"
    FOREIGN KEY ("eventId") REFERENCES "events"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "calendar_mutation_attempts_rescheduleId_fkey"
    FOREIGN KEY ("rescheduleId") REFERENCES "event_reschedules"("id")
    ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "calendar_mutation_attempts_tenant_key"
  ON "calendar_mutation_attempts"("tenantId", "attemptKey");
CREATE INDEX "calendar_mutation_attempts_eventId_status_idx"
  ON "calendar_mutation_attempts"("eventId", "status");
CREATE INDEX "calendar_mutation_attempts_rescheduleId_status_idx"
  ON "calendar_mutation_attempts"("rescheduleId", "status");
CREATE INDEX "calendar_mutation_attempts_status_updatedAt_idx"
  ON "calendar_mutation_attempts"("status", "updatedAt");

-- The old exact-start index cannot represent duration overlap and prevents an
-- authoritative Google move from being reflected when it reveals a conflict.
-- New writes take a PostgreSQL advisory transaction lock per owner/day and
-- perform an interval-overlap predicate before inserting or moving.
DROP INDEX IF EXISTS "events_unique_active_professional_slot";
CREATE UNIQUE INDEX "events_unique_active_internal_professional_slot"
  ON "events" ("tenantId", "professionalId", "startsAt")
  WHERE "status" <> 'cancelled'
    AND "professionalId" IS NOT NULL
    AND "calendarSyncStatus" = 'NOT_REQUIRED';
