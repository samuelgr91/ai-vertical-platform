-- Repair schema drift present in clean databases: SharedDocumentChunk has
-- exposed pageNumber since the RAG governance work, but the corresponding
-- additive column was omitted from the migration history.
ALTER TABLE "shared_document_chunks"
ADD COLUMN IF NOT EXISTS "pageNumber" INTEGER;
