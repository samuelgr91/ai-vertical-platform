-- Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- AlterTable: add chunk index and vector embedding
ALTER TABLE "document_chunks"
  ADD COLUMN "chunkIndex" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "embedding" vector(1536);

-- IVFFlat index for cosine similarity search
-- (kicks in at scale; brute-force is used below that threshold automatically)
CREATE INDEX "document_chunks_embedding_cosine_idx"
ON "document_chunks" USING ivfflat ("embedding" vector_cosine_ops) WITH (lists = 100);
