-- Point 9: durable correlation on inbound messages. Existing rows remain
-- nullable and receive correlation when they are processed again.
ALTER TABLE "messages"
ADD COLUMN "correlationId" VARCHAR(64),
ADD COLUMN "traceId" VARCHAR(32);

CREATE INDEX "messages_correlationId_idx" ON "messages"("correlationId");

-- Sanitized operational events. No message body, prompt, provider payload,
-- credential, phone number or clinical field is stored in this table.
CREATE TABLE "agent_observability_events" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "conversationId" UUID,
    "messageId" UUID,
    "correlationId" VARCHAR(64) NOT NULL,
    "requestId" VARCHAR(64),
    "jobId" VARCHAR(200),
    "traceId" VARCHAR(32) NOT NULL,
    "eventCode" VARCHAR(64) NOT NULL,
    "stage" VARCHAR(48) NOT NULL,
    "outcome" VARCHAR(24) NOT NULL,
    "errorCode" VARCHAR(64),
    "vertical" "TenantVertical",
    "durationMs" INTEGER,
    "attributes" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_observability_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "agent_observability_events_correlationId_createdAt_idx"
ON "agent_observability_events"("correlationId", "createdAt");

CREATE INDEX "agent_observability_events_traceId_createdAt_idx"
ON "agent_observability_events"("traceId", "createdAt");

CREATE INDEX "agent_observability_events_tenantId_eventCode_createdAt_idx"
ON "agent_observability_events"("tenantId", "eventCode", "createdAt");

CREATE INDEX "agent_observability_events_messageId_createdAt_idx"
ON "agent_observability_events"("messageId", "createdAt");

CREATE INDEX "agent_observability_events_createdAt_idx"
ON "agent_observability_events"("createdAt");

ALTER TABLE "agent_observability_events"
ADD CONSTRAINT "agent_observability_events_tenantId_fkey"
FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "agent_observability_events"
ADD CONSTRAINT "agent_observability_events_conversationId_fkey"
FOREIGN KEY ("conversationId") REFERENCES "conversations"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "agent_observability_events"
ADD CONSTRAINT "agent_observability_events_messageId_fkey"
FOREIGN KEY ("messageId") REFERENCES "messages"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
