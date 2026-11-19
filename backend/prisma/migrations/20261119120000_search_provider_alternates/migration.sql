-- CHAT-6 (2026-11-19): SearXNG, Brave and Kagi behind the existing web-search
-- provider config. One row per provider in the same table (`provider` slug is
-- already unique). Both columns are additive with safe defaults:
--   baseUrl — the SearXNG instance URL (not a secret); NULL for every other
--             provider, including every existing Bright Data row.
--   active  — the admin-selected search backend among searxng/brave/kagi.
--             Defaults false, so every existing instance keeps searching
--             through Bright Data until an admin explicitly selects another
--             provider in Admin → Settings → Web search.
ALTER TABLE "search_provider_configs" ADD COLUMN "baseUrl" TEXT;
ALTER TABLE "search_provider_configs" ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT false;
