-- Per-professional schedule fields (idempotent)
ALTER TABLE "professionals"
  ADD COLUMN IF NOT EXISTS "workingHours" JSONB,
  ADD COLUMN IF NOT EXISTS "slotDurationMins" INTEGER NOT NULL DEFAULT 30;

-- Backfill defaults: weekdays Mon–Fri 08:00–12:00 + 13:00–18:00, Sat 08:00–12:00, Sun closed.
UPDATE "professionals"
SET "workingHours" = jsonb_build_object(
  '0', '[]'::jsonb,
  '1', '[{"start":"08:00","end":"12:00"},{"start":"13:00","end":"18:00"}]'::jsonb,
  '2', '[{"start":"08:00","end":"12:00"},{"start":"13:00","end":"18:00"}]'::jsonb,
  '3', '[{"start":"08:00","end":"12:00"},{"start":"13:00","end":"18:00"}]'::jsonb,
  '4', '[{"start":"08:00","end":"12:00"},{"start":"13:00","end":"18:00"}]'::jsonb,
  '5', '[{"start":"08:00","end":"12:00"},{"start":"13:00","end":"18:00"}]'::jsonb,
  '6', '[{"start":"08:00","end":"12:00"}]'::jsonb
)
WHERE "workingHours" IS NULL;

-- Cancel duplicate (same tenant + professional + startsAt + not-cancelled) so the unique
-- index below can be created. Keep the oldest row; cancel the rest.
WITH dup AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY "tenantId", "professionalId", "startsAt"
           ORDER BY "createdAt" ASC
         ) AS rn
  FROM "events"
  WHERE status <> 'cancelled' AND "professionalId" IS NOT NULL
)
UPDATE "events"
SET status = 'cancelled'
WHERE id IN (SELECT id FROM dup WHERE rn > 1);

-- Prevent double-booking at the DB level. Partial: ignore cancelled and room-only events.
CREATE UNIQUE INDEX IF NOT EXISTS "events_unique_active_professional_slot"
  ON "events" ("tenantId", "professionalId", "startsAt")
  WHERE "status" <> 'cancelled' AND "professionalId" IS NOT NULL;
