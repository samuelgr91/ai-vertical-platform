-- CreateEnum
CREATE TYPE "Plan" AS ENUM ('SOLO', 'CLINIC', 'ENTERPRISE');

-- CreateEnum
CREATE TYPE "AgentSlug" AS ENUM ('COPILOTO_CONSULTA', 'RECEPCIONISTA_VIRTUAL', 'ANAMNESE_PRE_CONSULTA', 'FOLLOWUP_POS_CONSULTA', 'AGENTE_FATURAMENTO', 'AGENTE_COMPLIANCE', 'AGENTE_PRESCRICAO', 'PESQUISA_CLINICA');

-- DropForeignKey
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_tenantId_fkey";

-- DropIndex
DROP INDEX "document_chunks_embedding_cosine_idx";

-- AlterTable
ALTER TABLE "agents" ADD COLUMN     "templateId" UUID;

-- AlterTable
ALTER TABLE "notifications" ALTER COLUMN "id" DROP DEFAULT,
ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMP(3);

-- AlterTable
ALTER TABLE "tenants" ADD COLUMN     "plan" "Plan" NOT NULL DEFAULT 'SOLO',
ADD COLUMN     "planExpiresAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "agent_templates" (
    "id" UUID NOT NULL,
    "slug" "AgentSlug" NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "vertical" "TenantVertical" NOT NULL,
    "requiredPlan" "Plan" NOT NULL,
    "systemPrompt" TEXT NOT NULL,
    "toolsConfig" JSONB NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_agents" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "templateId" UUID NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "customConfig" JSONB,
    "activatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenant_agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_documents" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "vertical" "TenantVertical" NOT NULL,
    "fileUrl" TEXT,
    "status" "DocumentStatus" NOT NULL DEFAULT 'PENDING',
    "chunkCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shared_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_document_chunks" (
    "id" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "chunkIndex" INTEGER NOT NULL DEFAULT 0,
    "content" TEXT NOT NULL,
    "embedding" vector(1536),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_document_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_templates_slug_key" ON "agent_templates"("slug");

-- CreateIndex
CREATE INDEX "tenant_agents_tenantId_idx" ON "tenant_agents"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "tenant_agents_tenantId_templateId_key" ON "tenant_agents"("tenantId", "templateId");

-- CreateIndex
CREATE INDEX "shared_document_chunks_documentId_idx" ON "shared_document_chunks"("documentId");

-- AddForeignKey
ALTER TABLE "agents" ADD CONSTRAINT "agents_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "agent_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tenant_agents" ADD CONSTRAINT "tenant_agents_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tenant_agents" ADD CONSTRAINT "tenant_agents_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "agent_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_document_chunks" ADD CONSTRAINT "shared_document_chunks_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "shared_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
