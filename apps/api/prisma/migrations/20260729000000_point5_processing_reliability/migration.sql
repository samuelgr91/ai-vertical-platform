-- Point 5 — durable asynchronous-processing state and output idempotency.
--
-- PostgreSQL remains the source of truth for whether an inbound Message is
-- queued, being processed, waiting for retry, completed or terminally failed.
-- BullMQ coordinates execution, but a Redis restart or worker crash cannot
-- erase the attempt history or make a persisted reply execute twice.

CREATE TYPE "MessageProcessingStatus" AS ENUM (
  'PENDING_ENQUEUE',
  'ENQUEUE_FAILED',
  'QUEUED',
  'PROCESSING',
  'RETRY_SCHEDULED',
  'COMPLETED',
  'FAILED'
);

CREATE TYPE "MessageProcessingAttemptStatus" AS ENUM (
  'STARTED',
  'SUCCEEDED',
  'RETRY_SCHEDULED',
  'FAILED',
  'ABANDONED'
);

CREATE TYPE "OutboundDeliveryStatus" AS ENUM (
  'PENDING',
  'SENDING',
  'RETRY_SCHEDULED',
  'SENT',
  'AMBIGUOUS',
  'FAILED'
);

ALTER TABLE "messages"
  ADD COLUMN "processingStatus" "MessageProcessingStatus",
  ADD COLUMN "processingAttemptCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "processingMaxAttempts" INTEGER,
  ADD COLUMN "processingLastErrorCode" VARCHAR(64),
  ADD COLUMN "processingLastErrorMessage" VARCHAR(256),
  ADD COLUMN "processingStartedAt" TIMESTAMP(3),
  ADD COLUMN "processingCompletedAt" TIMESTAMP(3),
  ADD COLUMN "processingFailedAt" TIMESTAMP(3),
  ADD COLUMN "processingFallbackAt" TIMESTAMP(3),
  ADD COLUMN "processingReprocessCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "processingLastReprocessReason" VARCHAR(200),
  ADD COLUMN "processingLastReprocessedBy" VARCHAR(100),
  ADD COLUMN "processingLastReprocessedAt" TIMESTAMP(3),
  ADD COLUMN "inReplyToId" UUID;

CREATE UNIQUE INDEX "messages_inReplyToId_key"
  ON "messages"("inReplyToId");

CREATE INDEX "messages_processingStatus_createdAt_idx"
  ON "messages"("processingStatus", "createdAt");

ALTER TABLE "messages"
  ADD CONSTRAINT "messages_inReplyToId_fkey"
  FOREIGN KEY ("inReplyToId") REFERENCES "messages"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "message_processing_attempts" (
  "id"            UUID                              NOT NULL,
  "messageId"     UUID                              NOT NULL,
  "attemptNumber" INTEGER                           NOT NULL,
  "queueAttempt"  INTEGER                           NOT NULL,
  "jobId"         VARCHAR(200)                      NOT NULL,
  "status"        "MessageProcessingAttemptStatus"  NOT NULL DEFAULT 'STARTED',
  "errorCode"     VARCHAR(64),
  "errorMessage"  VARCHAR(256),
  "startedAt"     TIMESTAMP(3)                      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt"    TIMESTAMP(3),

  CONSTRAINT "message_processing_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "message_processing_attempts_messageId_fkey"
    FOREIGN KEY ("messageId") REFERENCES "messages"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "message_processing_attempts_messageId_attemptNumber_key"
  ON "message_processing_attempts"("messageId", "attemptNumber");

CREATE INDEX "message_processing_attempts_messageId_status_idx"
  ON "message_processing_attempts"("messageId", "status");

CREATE INDEX "message_processing_attempts_status_startedAt_idx"
  ON "message_processing_attempts"("status", "startedAt");

CREATE TABLE "outbound_message_deliveries" (
  "id"                UUID                     NOT NULL,
  "messageId"         UUID                     NOT NULL,
  "channel"           VARCHAR(24)              NOT NULL,
  "chunkIndex"        INTEGER                  NOT NULL,
  "contentHash"       VARCHAR(64)              NOT NULL,
  "status"            "OutboundDeliveryStatus" NOT NULL DEFAULT 'PENDING',
  "attemptCount"      INTEGER                  NOT NULL DEFAULT 0,
  "providerMessageId" VARCHAR(200),
  "lastErrorCode"     VARCHAR(64),
  "lastErrorMessage"  VARCHAR(256),
  "sendingStartedAt"  TIMESTAMP(3),
  "sentAt"            TIMESTAMP(3),
  "createdAt"         TIMESTAMP(3)             NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"         TIMESTAMP(3)             NOT NULL,

  CONSTRAINT "outbound_message_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "outbound_message_deliveries_messageId_fkey"
    FOREIGN KEY ("messageId") REFERENCES "messages"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "outbound_message_deliveries_messageId_channel_chunkIndex_key"
  ON "outbound_message_deliveries"("messageId", "channel", "chunkIndex");

CREATE INDEX "outbound_message_deliveries_status_updatedAt_idx"
  ON "outbound_message_deliveries"("status", "updatedAt");
