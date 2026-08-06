-- Repair pre-existing schema drift exposed by applying every migration to a
-- new database. All statements are additive/idempotent so deployments that
-- previously used `prisma db push` remain safe.

ALTER TYPE "AgentSlug" ADD VALUE IF NOT EXISTS 'TUTOR_INGLES';

-- gen_random_uuid() was required only to backfill the Point-11 migration.
-- Prisma owns the UUID default declared in the current data model.
ALTER TABLE "documents" ALTER COLUMN "sourceKey" DROP DEFAULT;
ALTER TABLE "shared_documents" ALTER COLUMN "sourceKey" DROP DEFAULT;

CREATE TABLE IF NOT EXISTS "student_profiles" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "contactId" UUID NOT NULL,
    "cefrLevel" TEXT NOT NULL DEFAULT 'A1',
    "nativeLanguage" TEXT NOT NULL DEFAULT 'pt-BR',
    "learningGoals" TEXT[],
    "weaknesses" TEXT[],
    "sessionsCount" INTEGER NOT NULL DEFAULT 0,
    "totalMinutes" INTEGER NOT NULL DEFAULT 0,
    "lastSessionAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "student_profiles_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "waitlist" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "contactId" UUID NOT NULL,
    "professionalId" UUID,
    "type" TEXT,
    "notes" TEXT,
    "status" TEXT NOT NULL DEFAULT 'waiting',
    "notifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "waitlist_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "studio_projects" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "contactId" UUID,
    "title" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL DEFAULT 'file',
    "sourceRef" TEXT,
    "videoUrl" TEXT,
    "durationSec" DOUBLE PRECISION,
    "trimStartSec" DOUBLE PRECISION,
    "trimEndSec" DOUBLE PRECISION,
    "segments" JSONB NOT NULL,
    "styleConfig" JSONB,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "studio_projects_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "student_profiles_contactId_key"
ON "student_profiles"("contactId");
CREATE INDEX IF NOT EXISTS "student_profiles_tenantId_idx"
ON "student_profiles"("tenantId");
CREATE INDEX IF NOT EXISTS "waitlist_tenantId_idx"
ON "waitlist"("tenantId");
CREATE INDEX IF NOT EXISTS "waitlist_tenantId_status_idx"
ON "waitlist"("tenantId", "status");
CREATE INDEX IF NOT EXISTS "studio_projects_tenantId_idx"
ON "studio_projects"("tenantId");
CREATE INDEX IF NOT EXISTS "studio_projects_tenantId_contactId_idx"
ON "studio_projects"("tenantId", "contactId");

DO $$ BEGIN
  ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_contactId_fkey"
    FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "waitlist" ADD CONSTRAINT "waitlist_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "waitlist" ADD CONSTRAINT "waitlist_contactId_fkey"
    FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "waitlist" ADD CONSTRAINT "waitlist_professionalId_fkey"
    FOREIGN KEY ("professionalId") REFERENCES "professionals"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "studio_projects" ADD CONSTRAINT "studio_projects_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "studio_projects" ADD CONSTRAINT "studio_projects_contactId_fkey"
    FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  IF to_regclass('document_chunks_document_version_idx') IS NOT NULL
     AND to_regclass('"document_chunks_documentId_documentVersion_idx"') IS NULL THEN
    ALTER INDEX "document_chunks_document_version_idx"
      RENAME TO "document_chunks_documentId_documentVersion_idx";
  END IF;
END $$;
DO $$ BEGIN
  IF to_regclass('documents_source_version_idx') IS NOT NULL
     AND to_regclass('"documents_sourceKey_version_idx"') IS NULL THEN
    ALTER INDEX "documents_source_version_idx" RENAME TO "documents_sourceKey_version_idx";
  END IF;
END $$;
DO $$ BEGIN
  IF to_regclass('documents_tenant_scope_current_status_idx') IS NOT NULL
     AND to_regclass('"documents_tenantId_knowledgeScope_isCurrent_status_idx"') IS NULL THEN
    ALTER INDEX "documents_tenant_scope_current_status_idx"
      RENAME TO "documents_tenantId_knowledgeScope_isCurrent_status_idx";
  END IF;
END $$;
DO $$ BEGIN
  IF to_regclass('"google_calendar_remote_events_tenantId_professionalId_startsAt_"') IS NOT NULL
     AND to_regclass('"google_calendar_remote_events_tenantId_professionalId_start_idx"') IS NULL THEN
    ALTER INDEX "google_calendar_remote_events_tenantId_professionalId_startsAt_"
      RENAME TO "google_calendar_remote_events_tenantId_professionalId_start_idx";
  END IF;
END $$;
DO $$ BEGIN
  IF to_regclass('shared_document_chunks_document_version_idx') IS NOT NULL
     AND to_regclass('"shared_document_chunks_documentId_documentVersion_idx"') IS NULL THEN
    ALTER INDEX "shared_document_chunks_document_version_idx"
      RENAME TO "shared_document_chunks_documentId_documentVersion_idx";
  END IF;
END $$;
DO $$ BEGIN
  IF to_regclass('shared_documents_source_version_idx') IS NOT NULL
     AND to_regclass('"shared_documents_sourceKey_version_idx"') IS NULL THEN
    ALTER INDEX "shared_documents_source_version_idx"
      RENAME TO "shared_documents_sourceKey_version_idx";
  END IF;
END $$;
DO $$ BEGIN
  IF to_regclass('shared_documents_vertical_scope_current_status_idx') IS NOT NULL
     AND to_regclass('"shared_documents_vertical_knowledgeScope_isCurrent_status_idx"') IS NULL THEN
    ALTER INDEX "shared_documents_vertical_scope_current_status_idx"
      RENAME TO "shared_documents_vertical_knowledgeScope_isCurrent_status_idx";
  END IF;
END $$;
