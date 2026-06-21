-- Reservations: hold a slot for a short TTL while the patient confirms.
ALTER TABLE "events"
  ADD COLUMN IF NOT EXISTS "reservedUntil" TIMESTAMP(3);

-- Webhook dedup: provider message id, unique → redelivery is a no-op.
ALTER TABLE "messages"
  ADD COLUMN IF NOT EXISTS "externalId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "messages_externalId_key"
  ON "messages" ("externalId")
  WHERE "externalId" IS NOT NULL;
