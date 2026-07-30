-- Point 12 — transactional Google Calendar outbox and explicit reconciliation.
--
-- PostgreSQL owns appointment availability. Every Calendar-facing domain
-- transition increments a monotonic generation and stores one command in the
-- same transaction. The worker may crash or retry without losing the command
-- or duplicating the deterministic Google event.

BEGIN;

CREATE TYPE "CalendarSyncStatus" AS ENUM (
  'NOT_REQUIRED',
  'PENDING',
  'RETRY_PENDING',
  'SYNCED',
  'CONFLICT',
  'FAILED'
);

CREATE TYPE "CalendarCommandOperation" AS ENUM (
  'CREATE',
  'UPDATE',
  'DELETE'
);

CREATE TYPE "CalendarOutboxStatus" AS ENUM (
  'PENDING',
  'PROCESSING',
  'RETRY',
  'COMPLETED',
  'CONFLICT',
  'FAILED'
);

CREATE TYPE "CalendarConflictType" AS ENUM (
  'REMOTE_MISSING',
  'REMOTE_TIME_CHANGED',
  'SLOT_COLLISION',
  'REMOTE_STATUS_MISMATCH'
);

CREATE TYPE "CalendarConflictStatus" AS ENUM (
  'OPEN',
  'RESOLVED'
);

ALTER TABLE "events"
  ADD COLUMN "calendarSyncStatus" "CalendarSyncStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
  ADD COLUMN "calendarSyncVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "calendarSyncedVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "calendarEventId" VARCHAR(1024),
  ADD COLUMN "calendarEventLink" VARCHAR(2048),
  ADD COLUMN "calendarLastSyncedAt" TIMESTAMP(3),
  ADD COLUMN "calendarLastCheckedAt" TIMESTAMP(3);

-- Preserve legacy mirrors previously stored only inside metadata.
UPDATE "events"
SET "calendarEventId" = metadata ->> 'googleEventId',
    "calendarEventLink" = metadata ->> 'googleLink',
    "calendarSyncStatus" = 'SYNCED'::"CalendarSyncStatus",
    "calendarSyncVersion" = 1,
    "calendarSyncedVersion" = 1,
    "calendarLastSyncedAt" = "updatedAt"
WHERE NULLIF(metadata ->> 'googleEventId', '') IS NOT NULL;

ALTER TABLE "events"
  ADD CONSTRAINT "events_calendar_versions_nonnegative"
    CHECK ("calendarSyncVersion" >= 0 AND "calendarSyncedVersion" >= 0),
  ADD CONSTRAINT "events_calendar_synced_not_ahead"
    CHECK ("calendarSyncedVersion" <= "calendarSyncVersion");

CREATE INDEX "events_tenantId_calendarSyncStatus_idx"
  ON "events"("tenantId", "calendarSyncStatus");

CREATE INDEX "events_calendarSyncStatus_calendarLastCheckedAt_idx"
  ON "events"("calendarSyncStatus", "calendarLastCheckedAt");

CREATE TABLE "calendar_outbox_commands" (
  "id"               UUID                       NOT NULL,
  "tenantId"         UUID                       NOT NULL,
  "eventId"          UUID                       NOT NULL,
  "operation"        "CalendarCommandOperation" NOT NULL,
  "aggregateVersion" INTEGER                    NOT NULL,
  "idempotencyKey"   VARCHAR(200)               NOT NULL,
  "status"           "CalendarOutboxStatus"     NOT NULL DEFAULT 'PENDING',
  "attemptCount"     INTEGER                    NOT NULL DEFAULT 0,
  "availableAt"      TIMESTAMP(3)               NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "claimedAt"        TIMESTAMP(3),
  "leaseExpiresAt"   TIMESTAMP(3),
  "claimedBy"        VARCHAR(100),
  "completedAt"      TIMESTAMP(3),
  "lastErrorCode"    VARCHAR(64),
  "lastErrorMessage" VARCHAR(256),
  "createdAt"        TIMESTAMP(3)               NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3)               NOT NULL,

  CONSTRAINT "calendar_outbox_commands_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "calendar_outbox_aggregate_version_positive"
    CHECK ("aggregateVersion" > 0),
  CONSTRAINT "calendar_outbox_attempt_count_nonnegative"
    CHECK ("attemptCount" >= 0),
  CONSTRAINT "calendar_outbox_commands_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "calendar_outbox_commands_eventId_fkey"
    FOREIGN KEY ("eventId") REFERENCES "events"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "calendar_outbox_event_version"
  ON "calendar_outbox_commands"("tenantId", "eventId", "aggregateVersion");

CREATE UNIQUE INDEX "calendar_outbox_tenant_key"
  ON "calendar_outbox_commands"("tenantId", "idempotencyKey");

CREATE INDEX "calendar_outbox_commands_status_availableAt_idx"
  ON "calendar_outbox_commands"("status", "availableAt");

CREATE INDEX "calendar_outbox_commands_eventId_status_aggregateVersion_idx"
  ON "calendar_outbox_commands"("eventId", "status", "aggregateVersion");

CREATE INDEX "calendar_outbox_commands_tenantId_status_idx"
  ON "calendar_outbox_commands"("tenantId", "status");

CREATE TABLE "calendar_sync_conflicts" (
  "id"              UUID                     NOT NULL,
  "tenantId"        UUID                     NOT NULL,
  "eventId"         UUID                     NOT NULL,
  "type"            "CalendarConflictType"   NOT NULL,
  "fingerprint"     VARCHAR(64)              NOT NULL,
  "status"          "CalendarConflictStatus" NOT NULL DEFAULT 'OPEN',
  "localStartsAt"   TIMESTAMP(3),
  "remoteStartsAt"  TIMESTAMP(3),
  "details"         JSONB,
  "firstDetectedAt" TIMESTAMP(3)             NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastDetectedAt"  TIMESTAMP(3)             NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt"      TIMESTAMP(3),

  CONSTRAINT "calendar_sync_conflicts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "calendar_sync_conflicts_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "calendar_sync_conflicts_eventId_fkey"
    FOREIGN KEY ("eventId") REFERENCES "events"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "calendar_conflicts_fingerprint"
  ON "calendar_sync_conflicts"("tenantId", "eventId", "fingerprint");

CREATE INDEX "calendar_sync_conflicts_tenantId_status_lastDetectedAt_idx"
  ON "calendar_sync_conflicts"("tenantId", "status", "lastDetectedAt");

CREATE INDEX "calendar_sync_conflicts_eventId_status_idx"
  ON "calendar_sync_conflicts"("eventId", "status");

COMMIT;
