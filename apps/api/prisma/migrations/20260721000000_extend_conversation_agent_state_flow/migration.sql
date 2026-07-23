-- Point 2 — persist incomplete conversational flow (flow / step / context /
-- flowExpiresAt) alongside the Point 1 pendingAction columns. All additions
-- are nullable so pre-existing rows remain valid without a backfill; a row
-- may now carry any combination of pending + flow, including only one.

ALTER TABLE "conversation_agent_states"
  ADD COLUMN "flow"          VARCHAR(32),
  ADD COLUMN "step"          VARCHAR(48),
  ADD COLUMN "context"       JSONB,
  ADD COLUMN "flowExpiresAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "conversation_agent_states_flowExpiresAt_idx"
  ON "conversation_agent_states" ("flowExpiresAt");
