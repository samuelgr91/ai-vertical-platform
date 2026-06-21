-- Phase 5: persist agent's "I can't handle this safely" signal on the conversation.
-- Audit-only — there is no operator queue or notification wired up yet.

ALTER TABLE "conversations"
  ADD COLUMN IF NOT EXISTS "needsHandoff" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "handoffReason" TEXT;

CREATE INDEX IF NOT EXISTS "conversations_tenantId_needsHandoff_idx"
  ON "conversations" ("tenantId", "needsHandoff");
