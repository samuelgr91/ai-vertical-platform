-- Point 11: RAG source governance, immutable source versions and retrieval
-- compatibility metadata.

BEGIN;

DO $$
BEGIN
    CREATE TYPE "KnowledgeScope" AS ENUM (
        'ADMINISTRATIVE',
        'CLINICAL',
        'EDUCATIONAL'
    );
EXCEPTION
    WHEN duplicate_object THEN NULL;
END
$$;

ALTER TABLE "documents"
ADD COLUMN IF NOT EXISTS "knowledgeScope" "KnowledgeScope" NOT NULL DEFAULT 'CLINICAL',
ADD COLUMN IF NOT EXISTS "sourceKey" UUID NOT NULL DEFAULT gen_random_uuid(),
ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN IF NOT EXISTS "isCurrent" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN IF NOT EXISTS "validFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN IF NOT EXISTS "validUntil" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "contentHash" VARCHAR(64),
ADD COLUMN IF NOT EXISTS "embeddingModel" VARCHAR(100) NOT NULL DEFAULT 'text-embedding-3-small',
ADD COLUMN IF NOT EXISTS "chunkingVersion" VARCHAR(32) NOT NULL DEFAULT 'semantic-512-v2';

-- Rows predating Point 11 retain an honest legacy marker. New uploads receive
-- the schema default and re-index scripts create a new source version when
-- moving a legacy source to the calibrated chunker.
UPDATE "documents"
SET "chunkingVersion" = 'legacy-token-v1';

-- Existing patient/case documents and clinical protocols remain CLINICAL.
-- Only the explicit tenant FAQ seed becomes patient-facing administrative
-- knowledge. Education tenant sources are tagged separately.
UPDATE "documents"
SET "knowledgeScope" = 'ADMINISTRATIVE'::"KnowledgeScope"
WHERE "contactId" IS NULL
  AND "caseId" IS NULL
  AND "documentType" = 'txt'
  AND metadata ->> 'source' = 'seed';

UPDATE "documents" d
SET "knowledgeScope" = 'EDUCATIONAL'::"KnowledgeScope"
FROM "tenants" t
WHERE t.id = d."tenantId"
  AND t.vertical = 'EDUCATION'::"TenantVertical"
  AND d."contactId" IS NULL
  AND d."caseId" IS NULL;

DO $$
BEGIN
    ALTER TABLE "documents"
    ADD CONSTRAINT "documents_version_positive" CHECK ("version" > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;

DO $$
BEGIN
    ALTER TABLE "documents"
    ADD CONSTRAINT "documents_validity_window" CHECK (
        "validUntil" IS NULL OR "validUntil" > "validFrom"
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;

DO $$
BEGIN
    ALTER TABLE "documents"
    ADD CONSTRAINT "documents_administrative_not_patient_bound" CHECK (
        "knowledgeScope" <> 'ADMINISTRATIVE'::"KnowledgeScope"
        OR ("contactId" IS NULL AND "caseId" IS NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS "documents_tenantId_sourceKey_version_key"
ON "documents"("tenantId", "sourceKey", "version");

CREATE UNIQUE INDEX IF NOT EXISTS "documents_one_current_source"
ON "documents"("tenantId", "sourceKey")
WHERE "isCurrent" = true;

CREATE INDEX IF NOT EXISTS "documents_tenant_scope_current_status_idx"
ON "documents"("tenantId", "knowledgeScope", "isCurrent", status);

CREATE INDEX IF NOT EXISTS "documents_source_version_idx"
ON "documents"("sourceKey", "version");

ALTER TABLE "document_chunks"
ADD COLUMN IF NOT EXISTS "documentVersion" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN IF NOT EXISTS "contentHash" VARCHAR(64),
ADD COLUMN IF NOT EXISTS "embeddingModel" VARCHAR(100) NOT NULL DEFAULT 'text-embedding-3-small',
ADD COLUMN IF NOT EXISTS "chunkingVersion" VARCHAR(32) NOT NULL DEFAULT 'semantic-512-v2';

UPDATE "document_chunks" dc
SET "documentVersion" = d.version,
    "embeddingModel" = d."embeddingModel",
    "chunkingVersion" = d."chunkingVersion"
FROM "documents" d
WHERE d.id = dc."documentId";

DO $$
BEGIN
    ALTER TABLE "document_chunks"
    ADD CONSTRAINT "document_chunks_version_positive" CHECK ("documentVersion" > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;

CREATE INDEX IF NOT EXISTS "document_chunks_document_version_idx"
ON "document_chunks"("documentId", "documentVersion");

ALTER TABLE "shared_documents"
ADD COLUMN IF NOT EXISTS "knowledgeScope" "KnowledgeScope" NOT NULL DEFAULT 'CLINICAL',
ADD COLUMN IF NOT EXISTS "sourceKey" UUID NOT NULL DEFAULT gen_random_uuid(),
ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN IF NOT EXISTS "isCurrent" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN IF NOT EXISTS "validFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN IF NOT EXISTS "validUntil" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "contentHash" VARCHAR(64),
ADD COLUMN IF NOT EXISTS "embeddingModel" VARCHAR(100) NOT NULL DEFAULT 'text-embedding-3-small',
ADD COLUMN IF NOT EXISTS "chunkingVersion" VARCHAR(32) NOT NULL DEFAULT 'semantic-512-v2';

UPDATE "shared_documents"
SET "chunkingVersion" = 'legacy-token-v1';

UPDATE "shared_documents"
SET "knowledgeScope" = 'EDUCATIONAL'::"KnowledgeScope"
WHERE vertical = 'EDUCATION'::"TenantVertical";

DO $$
BEGIN
    ALTER TABLE "shared_documents"
    ADD CONSTRAINT "shared_documents_version_positive" CHECK ("version" > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;

DO $$
BEGIN
    ALTER TABLE "shared_documents"
    ADD CONSTRAINT "shared_documents_validity_window" CHECK (
        "validUntil" IS NULL OR "validUntil" > "validFrom"
    );
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS "shared_documents_sourceKey_version_key"
ON "shared_documents"("sourceKey", "version");

CREATE UNIQUE INDEX IF NOT EXISTS "shared_documents_one_current_source"
ON "shared_documents"("sourceKey")
WHERE "isCurrent" = true;

CREATE INDEX IF NOT EXISTS "shared_documents_vertical_scope_current_status_idx"
ON "shared_documents"(vertical, "knowledgeScope", "isCurrent", status);

CREATE INDEX IF NOT EXISTS "shared_documents_source_version_idx"
ON "shared_documents"("sourceKey", "version");

ALTER TABLE "shared_document_chunks"
ADD COLUMN IF NOT EXISTS "documentVersion" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN IF NOT EXISTS "contentHash" VARCHAR(64),
ADD COLUMN IF NOT EXISTS "embeddingModel" VARCHAR(100) NOT NULL DEFAULT 'text-embedding-3-small',
ADD COLUMN IF NOT EXISTS "chunkingVersion" VARCHAR(32) NOT NULL DEFAULT 'semantic-512-v2',
ADD COLUMN IF NOT EXISTS metadata JSONB;

UPDATE "shared_document_chunks" sdc
SET "documentVersion" = sd.version,
    "embeddingModel" = sd."embeddingModel",
    "chunkingVersion" = sd."chunkingVersion"
FROM "shared_documents" sd
WHERE sd.id = sdc."documentId";

DO $$
BEGIN
    ALTER TABLE "shared_document_chunks"
    ADD CONSTRAINT "shared_document_chunks_version_positive" CHECK ("documentVersion" > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;

CREATE INDEX IF NOT EXISTS "shared_document_chunks_document_version_idx"
ON "shared_document_chunks"("documentId", "documentVersion");

COMMIT;
