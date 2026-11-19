-- 2026-11-15: scraping-browser zone (browser_api type) for the browser_* tools.
-- Consumed by the local --profile mcp gateway container (BRIGHTDATA_BROWSER_ZONE);
-- the store field is the validated source of truth the UI shows.
ALTER TABLE "search_provider_configs" ADD COLUMN "browserZone" TEXT;
