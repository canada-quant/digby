-- Project-scoped export/import (goal 7ee40dc6 / todo 16c321e5): make the chunk
-- embedding NULLABLE.
--
-- WHY: embedding vectors are MODEL-BOUND. A vector produced by the source's
-- Embeddings seat is structurally valid but semantically WRONG when restored into
-- an instance whose seat differs — retrieval degrades silently with no error.
-- So a bundle never carries vectors, and the importer leaves them NULL until the
-- destination re-embeds. With the column NOT NULL (20260221000000, line 62) an
-- import of ANY chunk raised `null value in column "embedding" violates
-- not-null constraint` and the whole transaction rolled back — i.e. no project
-- containing a knowledge-base document could be imported at all.
--
-- The HNSW index (project_chunks_embedding_idx) is retained: it still accelerates
-- the non-NULL rows, and every retrieval leg now filters `embedding IS NOT NULL`
-- so an un-embedded chunk is never ranked as if it were a distant match.

ALTER TABLE "project_chunks" ALTER COLUMN "embedding" DROP NOT NULL;
