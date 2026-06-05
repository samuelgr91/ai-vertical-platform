-- Add metadata JSON field to tenants for settings storage
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "metadata" JSONB;
