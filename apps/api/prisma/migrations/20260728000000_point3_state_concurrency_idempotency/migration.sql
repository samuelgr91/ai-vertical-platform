-- Point 3 — multi-instance concurrency for the conversational state.
--
-- Two changes, both additive and idempotent so they can be replayed on a
-- database that already carries Point 1/2 data without a reset:
--
--   1. A durable idempotency ledger for agent-state mutations. The winning
--      transaction records its result here while it bumps `version`, so a
--      retry replays the stored envelope instead of re-executing — and keeps
--      working across a NestJS restart, because the record lives in Postgres
--      rather than in memory or Redis.
--
--   2. Backfill of the tombstone contract. From now on an agent-state row is
--      never deleted while its conversation lives; an "empty" state is a row
--      with every layer NULL and a monotonically growing `version`. Nothing
--      to migrate structurally (the columns are already nullable), but the
--      comment on the table is updated so the invariant is discoverable in
--      psql.

CREATE TABLE IF NOT EXISTS "conversation_agent_state_mutations" (
  "id"               UUID         NOT NULL,
  "tenantId"         UUID         NOT NULL,
  "conversationId"   UUID         NOT NULL,
  "idempotencyKey"   VARCHAR(200) NOT NULL,
  "operation"        VARCHAR(48)  NOT NULL,
  "requestHash"      VARCHAR(64)  NOT NULL,
  "resultVersion"    INTEGER      NOT NULL,
  "responseSnapshot" JSONB        NOT NULL,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt"        TIMESTAMP(3) NOT NULL,

  CONSTRAINT "conversation_agent_state_mutations_pkey" PRIMARY KEY ("id")
);

-- One stored result per key, scoped to tenant + conversation. This is also the
-- concurrency gate: two identical simultaneous requests collide here and the
-- loser replays the winner's row instead of executing twice.
CREATE UNIQUE INDEX IF NOT EXISTS "cas_mutations_tenant_conv_key"
  ON "conversation_agent_state_mutations" ("tenantId", "conversationId", "idempotencyKey");

CREATE INDEX IF NOT EXISTS "conversation_agent_state_mutations_conversationId_idx"
  ON "conversation_agent_state_mutations" ("conversationId");

-- Retention sweep support: rows past expiresAt may be pruned without affecting
-- correctness, since a replay that old is no longer meaningful.
CREATE INDEX IF NOT EXISTS "conversation_agent_state_mutations_expiresAt_idx"
  ON "conversation_agent_state_mutations" ("expiresAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'conversation_agent_state_mutations_conversationId_fkey'
  ) THEN
    ALTER TABLE "conversation_agent_state_mutations"
      ADD CONSTRAINT "conversation_agent_state_mutations_conversationId_fkey"
      FOREIGN KEY ("conversationId") REFERENCES "conversations"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  -- Deliberately NO foreign key to conversation_agent_states: the ledger row
  -- is written BEFORE the state row exists on a create (it reserves the
  -- idempotency key first), so such a constraint would reject the very first
  -- mutation of every conversation. Cascade is unaffected — removing the
  -- conversation removes the ledger and the state row alike.

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'conversation_agent_state_mutations_tenantId_fkey'
  ) THEN
    ALTER TABLE "conversation_agent_state_mutations"
      ADD CONSTRAINT "conversation_agent_state_mutations_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

COMMENT ON COLUMN "conversation_agent_states"."version" IS
  'Optimistic-concurrency token. Absent row = logical version 0; creation writes 1; every successful mutation adds exactly 1. Writes are compare-and-set on the observed value. The row is never deleted while the conversation lives (tombstone), so the value never restarts and stale expectedVersion values cannot be resurrected (ABA).';
