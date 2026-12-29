/**
 * Depth pill, chip parsing, and "How Digby answered" row builder for mobile —
 * mirrors frontend/lib/depth-ux.ts + frontend/lib/answer-transparency.ts.
 * Fail-open: malformed payloads return null/empty and never throw.
 */

import type { CheckState, CheckStateName, DepthChip } from '@digby/api';

const CHECK_STATES: readonly CheckStateName[] = [
  'checking',
  'checked',
  'consulted',
  'updated',
  'disagreed',
  'interrupted',
  'skipped',
];

export type PillState =
  | { kind: 'checking' }
  | { kind: 'checked' }
  | { kind: 'consulted' }
  | { kind: 'updated'; changed: string[] }
  | { kind: 'disagreed'; changed: string[] }
  | { kind: 'interrupted' }
  | { kind: 'quick' }
  | null;

export interface MobileHowRow {
  key: string;
  n: number;
  name: string;
  role: string;
  note: string;
  /** Admin-only raw model id + web search indicator (undefined for non-admins). */
  model?: string;
  time?: string;
}

const DYNAMIC_CHECKER_KEY_RE = /^checker_(\d+)$/;
const ANONYMOUS_MODEL_KEY_RE = /^m(\d+)$/;
const SAFE_PEER_LABEL_RE = /^(?:Checker|Researcher)\s+\d+$/i;
const SEARCH_TOOLS = /search|scrape|browse|fetch|web/i;
const LEGACY_SEAT: Record<string, 'digby' | 'double_checker' | 'triple_checker'> = {
  digby: 'digby',
  kimi: 'digby',
  double_checker: 'double_checker',
  deepseek: 'double_checker',
  triple_checker: 'triple_checker',
  glm: 'triple_checker',
};
const LEGACY_NAMES: Record<'digby' | 'double_checker' | 'triple_checker', string> = {
  digby: 'Digby',
  double_checker: 'Double Checker',
  triple_checker: 'Triple Checker',
};

export function parseCheckState(raw: unknown): CheckState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.state !== 'string' || !(CHECK_STATES as readonly string[]).includes(r.state)) return null;
  const changed = Array.isArray(r.changed)
    ? r.changed.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map((c) => c.trim())
    : undefined;
  const out: CheckState = { state: r.state as CheckStateName };
  if (changed && changed.length) out.changed = changed;
  if (typeof r.revisionId === 'string' && r.revisionId) out.revisionId = r.revisionId;
  return out;
}

export function reduceCheckState(prev: CheckState | undefined, raw: unknown): CheckState | undefined {
  const next = parseCheckState(raw);
  if (!next) return prev;
  const prevTerminal = prev?.state === 'updated' || prev?.state === 'disagreed';
  const nextQuieter =
    next.state === 'checked' ||
    next.state === 'consulted' ||
    next.state === 'skipped' ||
    (prev?.state === 'updated' && next.state === 'disagreed') ||
    (prev?.state === 'disagreed' && next.state === 'updated');
  if (prevTerminal && nextQuieter && (!next.revisionId || next.revisionId === prev.revisionId)) {
    return prev;
  }
  return next;
}

export function pillFromMeta(meta: Record<string, unknown> | undefined, live?: CheckState): PillState {
  const c = live ?? parseCheckState(meta?.check);
  if (c) {
    switch (c.state) {
      case 'checking':
        return { kind: 'checking' };
      case 'checked':
        return { kind: 'checked' };
      case 'consulted':
        return { kind: 'consulted' };
      case 'updated':
        return { kind: 'updated', changed: c.changed ?? [] };
      case 'disagreed':
        return { kind: 'disagreed', changed: c.changed ?? [] };
      case 'interrupted':
        return { kind: 'interrupted' };
      case 'skipped':
        return null;
    }
  }
  if (!meta) return null;
  const depth = meta.depth as { plan?: { lane?: string } } | undefined;
  if (depth?.plan?.lane === 'quick') return { kind: 'quick' };
  if (meta.pendingCrossCheck === true) return { kind: 'checking' };
  if (meta.revision) return { kind: 'updated', changed: [] };
  const cc = meta.crossCheck as { outcome?: string } | undefined;
  if (cc?.outcome === 'unchanged') return { kind: 'checked' };
  if (cc?.outcome === 'reconcile_failed' || cc?.outcome === 'timeout') return { kind: 'interrupted' };
  return null;
}

export function isDeeperFindingsMeta(meta: Record<string, unknown> | undefined): boolean {
  return meta?.kind === 'deeper_findings';
}

export function isResearchMeta(meta: Record<string, unknown> | undefined, pill?: PillState): boolean {
  if (pill?.kind === 'consulted') return true;
  if (!meta) return false;
  return (
    meta.kind === 'deeper_findings' ||
    meta.mode === 'deep_research' ||
    meta.mode === 'deep_research_all'
  );
}

interface RawModelCard {
  response?: string;
  time?: number;
  error?: string;
  modelUsed?: string;
  model?: string;
  webSearchUsed?: boolean;
  toolCalls?: Array<{ name?: string }>;
}

function fmtSecs(ms?: number): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined;
  return `${(ms / 1000).toFixed(1)}s`;
}

function searchCount(r?: RawModelCard): number {
  return (r?.toolCalls ?? []).filter((t) => typeof t?.name === 'string' && SEARCH_TOOLS.test(t.name)).length;
}

function modelLine(r?: RawModelCard): string | undefined {
  const id = String(r?.modelUsed || r?.model || '').trim();
  const web = searchCount(r) > 0 || !!r?.webSearchUsed;
  if (!id) return web ? 'web search' : undefined;
  return web ? `${id} · web search` : id;
}

function peerNote(r: RawModelCard | undefined, isResearch: boolean): string {
  if (r?.error) return 'Didn’t finish.';
  const n = searchCount(r);
  if (n > 0) {
    return isResearch
      ? `Researched independently (searched the web ${n === 1 ? 'once' : `${n} times`}).`
      : `Checked independently (searched the web ${n === 1 ? 'once' : `${n} times`}).`;
  }
  if (r?.webSearchUsed) {
    return isResearch ? 'Researched independently with web search.' : 'Checked independently with web search.';
  }
  return isResearch ? 'Researched independently.' : 'Checked independently.';
}

/**
 * Build expandable "How Digby answered" rows from message metadata, matching
 * web's answer-transparency.ts: lead first, then dynamic checker_1..N (or
 * anonymized m1..mN), then legacy double_checker/triple_checker. Raw vendor
 * model IDs are included ONLY when `showModels === true` (admins).
 */
export function buildMobileHowRows(
  meta: Record<string, unknown> | undefined,
  pill: PillState,
  opts: { showModels?: boolean } = {}
): MobileHowRow[] {
  if (!meta) return [];
  const showModels = opts.showModels === true;
  const isResearch = isResearchMeta(meta, pill);
  const rawModels = meta.models && typeof meta.models === 'object' ? (meta.models as Record<string, unknown>) : {};
  const modelLabels =
    meta.modelLabels && typeof meta.modelLabels === 'object'
      ? (meta.modelLabels as Record<string, string>)
      : {};

  const byLegacy = new Map<'digby' | 'double_checker' | 'triple_checker', { key: string; r: RawModelCard }>();
  const dynamicPeers: Array<{ index: number; key: string; r: RawModelCard }> = [];
  const anonPeers: Array<{ index: number; key: string; r: RawModelCard }> = [];

  for (const [key, val] of Object.entries(rawModels)) {
    if (!val || typeof val !== 'object') continue;
    const dyn = DYNAMIC_CHECKER_KEY_RE.exec(key);
    if (dyn) {
      dynamicPeers.push({ index: Number(dyn[1]), key, r: val as RawModelCard });
      continue;
    }
    const anon = ANONYMOUS_MODEL_KEY_RE.exec(key);
    if (anon) {
      anonPeers.push({ index: Number(anon[1]), key, r: val as RawModelCard });
      continue;
    }
    const seat = LEGACY_SEAT[key];
    if (seat && !byLegacy.has(seat)) {
      byLegacy.set(seat, { key, r: val as RawModelCard });
    }
  }
  dynamicPeers.sort((a, b) => a.index - b.index);
  if (byLegacy.size === 0 && dynamicPeers.length === 0 && anonPeers.length > 0) {
    anonPeers.sort((a, b) => a.index - b.index);
    const [lead, ...rest] = anonPeers;
    if (lead) byLegacy.set('digby', { key: lead.key, r: lead.r });
    rest.forEach((p, idx) => {
      dynamicPeers.push({ index: idx + 1, key: `checker_${idx + 1}`, r: p.r });
    });
  }

  const rows: MobileHowRow[] = [];
  const digby = byLegacy.get('digby');
  if (digby) {
    const nSearch = searchCount(digby.r);
    rows.push({
      key: showModels ? digby.key : 'digby',
      n: rows.length + 1,
      name: (showModels && (modelLabels[digby.key] || modelLabels.digby)) || LEGACY_NAMES.digby,
      role: 'wrote the answer',
      note: digby.r.error
        ? 'Couldn’t finish this part.'
        : nSearch > 0
          ? `Searched the web ${nSearch === 1 ? 'once' : `${nSearch} times`} before answering.`
          : digby.r.webSearchUsed
            ? 'Searched the web before answering.'
            : 'Answered directly.',
      model: showModels ? modelLine(digby.r) : undefined,
      time: fmtSecs(digby.r.time),
    });
  }

  for (const peer of dynamicPeers) {
    const defaultLabel = `${isResearch ? 'Researcher' : 'Checker'} ${peer.index}`;
    const rawLabel = typeof modelLabels[peer.key] === 'string' ? modelLabels[peer.key].trim() : '';
    const safeLabel = rawLabel && SAFE_PEER_LABEL_RE.test(rawLabel) ? rawLabel : defaultLabel;
    rows.push({
      key: peer.key,
      n: rows.length + 1,
      name: showModels ? rawLabel || defaultLabel : safeLabel,
      role: isResearch ? 'researched independently' : 'reviewed it',
      note: peerNote(peer.r, isResearch),
      model: showModels ? modelLine(peer.r) : undefined,
      time: fmtSecs(peer.r.time),
    });
  }

  for (const seat of ['double_checker', 'triple_checker'] as const) {
    const hit = byLegacy.get(seat);
    if (!hit) continue;
    rows.push({
      key: showModels ? hit.key : seat,
      n: rows.length + 1,
      name: (showModels && (modelLabels[hit.key] || modelLabels[seat])) || LEGACY_NAMES[seat],
      role: isResearch ? 'researched independently' : 'reviewed it',
      note: peerNote(hit.r, isResearch),
      model: showModels ? modelLine(hit.r) : undefined,
      time: fmtSecs(hit.r.time),
    });
  }

  return rows;
}

export function parseEscalateChip(rawChips: unknown): DepthChip | null {
  if (!Array.isArray(rawChips)) return null;
  for (const item of rawChips) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (c.kind === 'escalate' && typeof c.escalationOf === 'string' && c.escalationOf) {
      return {
        kind: 'escalate',
        label: typeof c.label === 'string' && c.label.trim() ? c.label.trim() : 'Dig deeper',
        escalationOf: c.escalationOf,
        nextRung: typeof c.nextRung === 'string' ? c.nextRung : undefined,
        etaText: typeof c.etaText === 'string' ? c.etaText : undefined,
      };
    }
  }
  return null;
}

export function parseFollowUps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim())
    .slice(0, 4);
}
