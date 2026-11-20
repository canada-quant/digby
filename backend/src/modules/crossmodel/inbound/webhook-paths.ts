/**
 * AGT-2 — the signed inbound webhook paths, relative to an API prefix
 * (/api/crossmodel or /api/digby). Case-insensitive and trailing-slash
 * tolerant, so it covers exactly what Express's default router also matches
 * (an exact-match matcher here would be a limiter bypass — the
 * WEBHOOK_FIRE_PATH_RE lesson). Pure leaf: app.ts imports it for the limiter.
 */
export const INBOUND_WEBHOOK_PATH_RE = /^\/inbound\/(?:slack\/events|discord\/interactions|whatsapp\/webhook|email)\/?$/i;
