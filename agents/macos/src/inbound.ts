/**
 * AGT-2 — iMessage INBOUND: forward new incoming iMessages from the owner's
 * allowlisted contacts to Digby over the existing agent link.
 *
 * The agent has always READ chat.db on demand (list_chats / get_messages, Full
 * Disk Access) and ignored incoming messages otherwise. This forwarder adds a
 * small loop beside the command long-poll:
 *
 *   1. every 60 s it fetches GET /digby/imessage/agent/inbound-config
 *      (agent-token auth): { enabled, allowlist: [handles], allowGroups,
 *      pollSeconds }. The allowlist is set by the owner in Digby → Account →
 *      Integrations → iMessage; EMPTY means off.
 *   2. every `pollSeconds` it reads chat.db rows with ROWID above a persisted
 *      watermark that are NOT from the owner (is_from_me = 0), keeps only
 *      messages from allowlisted handles (and drops group chats unless the
 *      owner opted in), and POSTs them to /digby/imessage/agent/inbound.
 *      Messages from anyone else NEVER leave the Mac.
 *   3. the watermark advances past every row read once the POST succeeded
 *      (or immediately while inbound is off), so history is never replayed:
 *      the first run starts at the current newest row, and turning inbound on
 *      later does not flood Digby with the backlog. A failed POST keeps the
 *      watermark — the next tick retries and the backend dedupes by guid.
 *
 * Pure logic + injected I/O so it is unit-testable on Linux (the chat.db query
 * lives in inbound-chatdb.ts; index.ts wires the real dependencies). Kept out
 * of computer.ts on purpose.
 */

import type { AgentConfig } from './config';

export interface InboundRow {
  rowId: number;
  guid: string;
  handle: string;
  text: string;
  date: string | null;
  chatGuid: string | null;
  isGroup: boolean;
  displayName?: string | null;
}

export interface InboundConfig {
  enabled: boolean;
  allowlist: string[];
  allowGroups: boolean;
  /** Optional explicit list of allowlisted group chatGuids (G19 Group Privacy Mode). */
  allowedGroups?: string[];
  pollSeconds: number;
}

export const INBOUND_CONFIG_TTL_MS = 60_000;
export const INBOUND_READ_LIMIT = 200;
export const INBOUND_POST_BATCH = 50;
const MIN_POLL_SECONDS = 5;
const MAX_POLL_SECONDS = 300;

/**
 * Normalise a handle: emails lowercased; phone numbers to digits (leading +
 * kept). '' for anything else. MIRRORS backend/src/modules/digby/inbound/
 * handles.ts normalizeHandle — keep the two in step.
 */
export const HANDLE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\p{Cf}]/u;

export function normalizeHandle(raw: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (HANDLE_CONTROL_RE.test(s)) return '';
  if (s.includes('@')) return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s.toLowerCase() : '';
  const digits = s.replace(/\D/g, '');
  if (digits.length < 5 || digits.length > 15) return '';
  return s.startsWith('+') ? `+${digits}` : digits;
}

/** Same person? Exact, or (phones) the same last 10 digits when both carry ≥ 10. Mirrors the backend. */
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

/** The rows that may leave the Mac: allowlisted sender, text present, groups only when opted in (and allowlisted when specified). */
export function selectForwardable(rows: InboundRow[], cfg: InboundConfig): InboundRow[] {
  if (!cfg.enabled || !cfg.allowlist.length) return [];
  const hasGroupAllowlist = Array.isArray(cfg.allowedGroups);
  return rows.filter((r) => {
    if (!r.guid || !String(r.text ?? '').trim()) return false;
    if (!cfg.allowlist.some((h) => handlesMatch(h, r.handle))) return false;
    if (r.isGroup) {
      if (!cfg.allowGroups) return false;
      if (hasGroupAllowlist && (!r.chatGuid || !cfg.allowedGroups!.includes(r.chatGuid))) return false;
    }
    return true;
  });
}

/** The watermark after reading `rows` (the highest ROWID seen, never lower than before). */
export function nextWatermark(current: number, rows: InboundRow[]): number {
  return rows.reduce((m, r) => (r.rowId > m ? r.rowId : m), current);
}

export function parseInboundConfig(body: any): InboundConfig {
  const poll = Number(body?.pollSeconds);
  const allowedGroups = Array.isArray(body?.allowedGroups)
    ? body.allowedGroups.filter((g: unknown): g is string => typeof g === 'string' && g.trim().length > 0).map((g: string) => g.trim())
    : undefined;
  return {
    enabled: body?.enabled === true,
    allowlist: Array.isArray(body?.allowlist) ? body.allowlist.filter((h: unknown) => typeof h === 'string') : [],
    allowGroups: body?.allowGroups === true,
    ...(allowedGroups !== undefined ? { allowedGroups } : {}),
    pollSeconds: Number.isFinite(poll) ? Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, poll)) : 10,
  };
}

export interface ForwarderDeps {
  getConfig(): AgentConfig | null;
  readNewMessages(afterRowId: number, limit: number): InboundRow[];
  maxRowId(): number;
  loadWatermark(): number | null;
  saveWatermark(n: number): void;
  log(msg: string): void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface ForwarderState {
  cfg: InboundConfig | null;
  cfgAt: number;
  watermark: number | null;
}

const OFF: InboundConfig = { enabled: false, allowlist: [], allowGroups: false, pollSeconds: 30 };

async function fetchConfig(deps: ForwarderDeps, agent: AgentConfig): Promise<InboundConfig> {
  const f = deps.fetchImpl ?? fetch;
  const res = await f(`${agent.apiBaseUrl}/digby/imessage/agent/inbound-config`, { headers: { 'X-Agent-Token': agent.agentToken } });
  if (!res.ok) return { ...OFF, pollSeconds: res.status === 404 ? MAX_POLL_SECONDS : 30 }; // 404 = an older backend
  return parseInboundConfig(await res.json().catch(() => ({})));
}

/** One tick. Never throws. Returns how many messages left the Mac. */
export async function forwardOnce(deps: ForwarderDeps, state: ForwarderState): Promise<{ forwarded: number; pollSeconds: number }> {
  const now = (deps.now ?? Date.now)();
  const agent = deps.getConfig();
  if (!agent?.agentToken) return { forwarded: 0, pollSeconds: 30 };
  try {
    if (!state.cfg || now - state.cfgAt >= INBOUND_CONFIG_TTL_MS) {
      state.cfg = await fetchConfig(deps, agent).catch(() => state.cfg ?? OFF);
      state.cfgAt = now;
    }
    const cfg = state.cfg ?? OFF;
    if (state.watermark === null) {
      const saved = deps.loadWatermark();
      state.watermark = saved ?? deps.maxRowId();
      if (saved === null) deps.saveWatermark(state.watermark);
    }
    const rows = deps.readNewMessages(state.watermark, INBOUND_READ_LIMIT);
    if (!rows.length) return { forwarded: 0, pollSeconds: cfg.pollSeconds };
    const send = selectForwardable(rows, cfg);
    if (send.length) {
      const f = deps.fetchImpl ?? fetch;
      for (let i = 0; i < send.length; i += INBOUND_POST_BATCH) {
        const batch = send.slice(i, i + INBOUND_POST_BATCH).map((r) => ({
          guid: r.guid, handle: r.handle, text: r.text, date: r.date, chatGuid: r.chatGuid ?? undefined, isGroup: r.isGroup,
          ...(r.displayName ? { displayName: r.displayName } : {}),
        }));
        const res = await f(`${agent.apiBaseUrl}/digby/imessage/agent/inbound`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Agent-Token': agent.agentToken },
          body: JSON.stringify({ messages: batch }),
        });
        if (!res.ok) {
          deps.log(`⚠️  iMessage inbound: Digby refused the batch (HTTP ${res.status}) — will retry`);
          return { forwarded: i, pollSeconds: cfg.pollSeconds };
        }
      }
    }
    state.watermark = nextWatermark(state.watermark, rows);
    deps.saveWatermark(state.watermark);
    if (send.length) deps.log(`📨 iMessage inbound: forwarded ${send.length} message(s) from allowlisted contacts`);
    return { forwarded: send.length, pollSeconds: cfg.pollSeconds };
  } catch (e: any) {
    deps.log(`⚠️  iMessage inbound tick failed (will retry): ${e?.message ?? e}`);
    return { forwarded: 0, pollSeconds: state.cfg?.pollSeconds ?? 30 };
  }
}

/** Start the loop (self-rescheduling, unref'd so it never holds the process). Returns a stop function. */
export function startInboundForwarder(deps: ForwarderDeps): () => void {
  const state: ForwarderState = { cfg: null, cfgAt: 0, watermark: null };
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const tick = async () => {
    if (stopped) return;
    const { pollSeconds } = await forwardOnce(deps, state);
    if (stopped) return;
    timer = setTimeout(tick, pollSeconds * 1000);
    (timer as any).unref?.();
  };
  timer = setTimeout(tick, 5_000);
  (timer as any).unref?.();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
