-- Persistent cross-turn state for the healthcare receptionist agent.
-- 1:1 with Conversation. Cascades on tenant/conversation delete.
-- Owned by the Core API — the FastAPI agent talks HTTP, not Postgres.

CREATE TABLE IF NOT EXISTS "conversation_agent_states" (
  "conversationId" UUID PRIMARY KEY,
  "tenantId"       UUID NOT NULL,
  "pendingAction"  JSONB,
  "expiresAt"      TIMESTAMP(3),
  "version"        INTEGER NOT NULL DEFAULT 1,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL,
  CONSTRAINT "conversation_agent_states_conversationId_fkey"
    FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "conversation_agent_states_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "conversation_agent_states_tenantId_idx"
  ON "conversation_agent_states" ("tenantId");

CREATE INDEX IF NOT EXISTS "conversation_agent_states_expiresAt_idx"
  ON "conversation_agent_states" ("expiresAt");
