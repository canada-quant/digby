/**
 * AGT-2 — iMessage handle normalisation and the contact allowlist shape.
 * Pure leaf (the agent-link parser and the settings store both use it).
 */

export interface AllowlistEntry {
  handle: string;
  label?: string;
}

export const IMESSAGE_ALLOWLIST_MAX = 50;

/**
 * Normalise an iMessage handle: emails lowercased; phone numbers reduced to
 * digits (a leading + kept). Returns '' for anything that is neither.
 * MIRRORED in imessage-agent/src/inbound.ts — keep the two in step.
 */
export function normalizeHandle(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s.toLowerCase() : '';
  const digits = s.replace(/\D/g, '');
  if (digits.length < 5 || digits.length > 15) return '';
  return s.startsWith('+') ? `+${digits}` : digits;
}

/** Same person? Exact match, or (phones) the same last 10 digits when both carry at least 10. */
export function handlesMatch(a: string, b: string): boolean {
  const x = normalizeHandle(a);
  const y = normalizeHandle(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.includes('@') || y.includes('@')) return false;
  const dx = x.replace(/\D/g, '');
  const dy = y.replace(/\D/g, '');
  return dx.length >= 10 && dy.length >= 10 && dx.slice(-10) === dy.slice(-10);
}

export function parseAllowlist(raw: unknown): AllowlistEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AllowlistEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const handle = normalizeHandle(typeof item === 'string' ? item : (item as any)?.handle);
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    const label = typeof (item as any)?.label === 'string' ? String((item as any).label).trim().slice(0, 60) : '';
    out.push({ handle, ...(label ? { label } : {}) });
    if (out.length >= IMESSAGE_ALLOWLIST_MAX) break;
  }
  return out;
}

