/**
 * AGT-2 — the signed inbound webhook paths, relative to the API prefix
 * (`/api/digby`). Case-insensitive and trailing-slash
 * tolerant, so it covers exactly what Express's default router also matches
 * (an exact-match matcher here would be a limiter bypass — the
 * WEBHOOK_FIRE_PATH_RE lesson). Pure leaf: app.ts imports it for the limiter.
 * SUP-3 adds the Slack interactivity (offer buttons) and Teams activity paths.
 */
export const INBOUND_WEBHOOK_PATH_RE = /^\/inbound\/(?:slack\/events|slack\/interactivity|discord\/interactions|whatsapp\/webhook|email|teams\/messages|signal\/webhook|matrix\/events|homeassistant\/webhook)\/?$/i;
