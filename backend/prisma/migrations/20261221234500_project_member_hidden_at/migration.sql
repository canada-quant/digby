-- AlterTable
-- Per-member "hide from my sidebar" (archive-for-me) for shared folders.
-- Nullable, no default: NULL = visible for all existing rows.
ALTER TABLE "project_members" ADD COLUMN "hiddenAt" TIMESTAMP(3);
