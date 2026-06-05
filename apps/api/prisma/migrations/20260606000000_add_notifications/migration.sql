CREATE TABLE "notifications" (
  "id"         UUID        NOT NULL DEFAULT gen_random_uuid(),
  "tenantId"   UUID        NOT NULL,
  "type"       TEXT        NOT NULL,
  "title"      TEXT        NOT NULL,
  "body"       TEXT        NOT NULL,
  "read"       BOOLEAN     NOT NULL DEFAULT false,
  "metadata"   JSONB,
  "createdAt"  TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "notifications_tenantId_idx"      ON "notifications"("tenantId");
CREATE INDEX "notifications_tenantId_read_idx" ON "notifications"("tenantId", "read");

ALTER TABLE "notifications"
  ADD CONSTRAINT "notifications_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE;
