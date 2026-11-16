-- 2026-11-15: dedicated SERP zone for search_engine (Bright Data accounts with
-- a `serp`-type zone route search there instead of the unlocker zone; null =
-- keep riding the unlocker zone, the pre-2026-11-15 behavior).
ALTER TABLE "search_provider_configs" ADD COLUMN "serpZone" TEXT;
