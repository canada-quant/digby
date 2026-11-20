/**
 * AGT-7 — COMPUTER-CONTROL FALLBACK for apps without a connector.
 *
 * When the user asks Digby to act in an app none of the run's tools covers,
 * the agent should not just fail. Depending on the user's setting
 * (connector-prefs.ts: off / ask / allow) it OFFERS, or with standing
 * permission USES, the paired computer (computer_task — Mac with AGT-6
 * accessibility elements, Windows with UI Automation) or the browser agent
 * (browser_task, AGT-4).
 *
 * Two pure pieces (pinned by connector-fallback.agt7.test.ts):
 *   routeAppRequest()          — the decision for one app: connector / use /
 *                                offer / decline, with the reason;
 *   buildConnectorFallbackNote() — the routing note in the chat agent's tool
 *                                guidance (chat-context.ts, next to the
 *                                integration status block).
 *
 * The rules the note carries — and nothing in it can loosen:
 *   - a connected app ALWAYS goes through its connector (the fallback is only
 *     for apps with no connector on the run);
 *   - the device's own computer-use consent: no paired computer that is online
 *     and has granted control (macOS Accessibility + Screen Recording) ⇒ no
 *     computer_task; the computer agent's owner-presence gate still applies;
 *   - SUP-1: clicks are invisible to the connector approval cards, so anything
 *     that sends, posts, pays, deletes, shares or changes access is confirmed
 *     in chat first — the user's ask / hand-off categories named;
 *   - unattended runs never act this way; they propose.
 */

import type { FallbackMode } from './connector-prefs';
import type { BrowserState, ComputerState } from './connector-catalog';

export interface FallbackContext {
  mode: FallbackMode;
  computer: ComputerState;
  /** 'Mac', 'PC' or 'computer'. */
  computerNoun: string;
  browser: BrowserState;
  /** Apps the user reaches through a connector on this run (built-in connections + MCP servers). */
  connectedApps: string[];
  /** Approval categories that ask (or hand off) first for this user — labels. */
  askFirst: string[];
}

export type FallbackRoute = 'connector' | 'use' | 'offer' | 'decline';
export type FallbackReason = 'connected' | 'setting_off' | 'no_device' | 'no_consent' | 'offline' | 'unattended' | 'setting_ask' | 'setting_allow';

function norm(s: string): string {
  return String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Is `app` one of the connected apps? (name containment either way, ≥ 3 letters.) */
export function hasConnector(app: string, connectedApps: readonly string[]): boolean {
  const a = norm(app);
  if (a.length < 2) return false;
  return connectedApps.some((c) => {
    const n = norm(c);
    return n.length >= 3 && (n === a || n.includes(a) || a.includes(n));
  });
}

/** The routing decision for one request to act in `app`. */
export function routeAppRequest(app: string, ctx: Pick<FallbackContext, 'mode' | 'computer' | 'browser' | 'connectedApps'> & { machine?: boolean }): { route: FallbackRoute; via: 'computer' | 'browser' | null; reason: FallbackReason } {
  if (hasConnector(app, ctx.connectedApps)) return { route: 'connector', via: null, reason: 'connected' };
  if (ctx.mode === 'off') return { route: 'decline', via: null, reason: 'setting_off' };
  const computerReady = ctx.computer === 'ready';
  const browserActs = ctx.browser === 'act';
  if (!computerReady && !browserActs) {
    return { route: 'decline', via: null, reason: ctx.computer === 'no_consent' ? 'no_consent' : ctx.computer === 'offline' ? 'offline' : 'no_device' };
  }
  const via = computerReady ? 'computer' : 'browser';
  if (ctx.machine) return { route: 'offer', via, reason: 'unattended' };
  return ctx.mode === 'allow' ? { route: 'use', via, reason: 'setting_allow' } : { route: 'offer', via, reason: 'setting_ask' };
}

/** The routing note for the chat agent's tool guidance. '' only when there is no user. */
export function buildConnectorFallbackNote(ctx: FallbackContext): string {
  const noun = ctx.computerNoun || 'computer';
  const lines: string[] = ['[APPS WITHOUT A CONNECTOR — ROUTING]'];
  const connected = [...new Set(ctx.connectedApps.filter(Boolean))].slice(0, 30);
  lines.push(`This applies ONLY when the user asks you to do something in an app that none of your tools covers. ${connected.length
    ? `Connected right now: ${connected.join(', ')} — for these ALWAYS use the connector's own tools, never the computer or the browser.`
    : 'No app is connected right now beyond what your tools show.'} An app with an MCP tool on this run counts as connected.`);
  const computerReady = ctx.computer === 'ready';
  const browserActs = ctx.browser === 'act';
  const means = [computerReady ? `their ${noun} (computer_task — their real apps and logins)` : '', browserActs ? 'the browser (browser_task)' : ''].filter(Boolean).join(' or ');

  if (ctx.mode === 'off') {
    lines.push('Setting: OFF. Do not offer or use computer_task / browser_task as a stand-in for a missing connector. Say plainly that there is no connector for that app yet, and point the user to Account → Integrations, where they can search the catalogue or press "Request a connector". If they then ask you outright to use their computer or the browser, that is their call — follow it.');
  } else if (!means) {
    lines.push(`Setting: ${ctx.mode.toUpperCase()}, but nothing can act for them right now — ${ctx.computer === 'no_consent' ? `their paired ${noun} has not granted control (Accessibility and Screen Recording are off in the Digby helper)` : ctx.computer === 'offline' ? `their paired ${noun} is offline` : 'no paired computer can be controlled'} and the browser can only read. Say there is no connector, and suggest ${ctx.computer === 'no_consent' ? 'turning those permissions on' : ctx.computer === 'offline' ? 'opening the Digby desktop app' : 'pairing the Digby desktop app (Account → Integrations → Your computer)'} or requesting a connector.`);
  } else if (ctx.mode === 'ask') {
    lines.push(`Setting: ASK. OFFER, do not act: say there is no connector for that app and offer to do it with ${means}. Wait for their yes in chat before calling the tool. If they say yes, do exactly what they asked and nothing more.`);
  } else {
    lines.push(`Setting: ALLOW (standing permission). Instead of failing, do it with ${means}${computerReady && browserActs ? ' — prefer the computer when the job needs their own logged-in apps' : ''}. Say in your answer that you used computer control because the app has no connector.`);
  }
  if (ctx.mode !== 'off' && means) {
    if (ctx.computer === 'no_consent') lines.push(`Their paired ${noun} has NOT granted control (Accessibility / Screen Recording off): never call computer_task for this; use the browser or explain how to grant it.`);
    if (ctx.computer === 'offline') lines.push(`Their paired ${noun} is offline: computer_task cannot run now.`);
    const ask = ctx.askFirst.length ? ` For this user that includes: ${ctx.askFirst.join(', ')}.` : '';
    lines.push(`Approval rules still apply when you act through the computer or the browser — the confirm cards that guard connector tools cannot see clicks. Before you send, post, pay or buy, delete, share or change access in an app, ask the user to confirm in chat (ask_user) and wait.${ask} Payments, deleting data, public sharing and access changes ALWAYS need that confirmation.`);
    lines.push('On an unattended (scheduled or automatic) run, never use the computer or the browser to change anything in an app without a connector: put the proposed action in your answer instead.');
  }
  lines.push('[/APPS WITHOUT A CONNECTOR]');
  return lines.join('\n');
}

// ── I/O: the viewer's devices, connections and rules ────────────────────────

/** Paired-computer and browser state for the fallback — the device's own consent included. Never throws. */
export async function fallbackDevices(userId: string): Promise<{ computer: ComputerState; browser: BrowserState; computerNoun: string }> {
  try {
    const [{ listAgents, isOnline }, { computerUseAvailable }, { agentPermissions }, { localBrowserAvailable }, { BROWSER_SERVICE_ENABLED }] = await Promise.all([
      import('../imessage/imessage.service'),
      import('../computer-agent/availability'),
      import('../imessage/agent-capabilities'),
      import('../browser-agent/router'),
      import('../browser-agent/session-browser-client'),
    ]);
    const agents = await listAgents(userId);
    const browser: BrowserState = BROWSER_SERVICE_ENABLED() || agents.some((a: any) => localBrowserAvailable(a)) ? 'act' : 'read';
    if (!agents.length) return { computer: 'none', browser, computerNoun: 'computer' };
    const capable = agents.filter((a: any) => computerUseAvailable(a));
    const pick: any = capable.find((a: any) => a.isDefault) ?? capable[0] ?? agents[0];
    const computerNoun = pick?.platform === 'windows' ? 'PC' : 'Mac';
    // None can be driven: all offline, or online but unable (too old / no computer capability).
    if (!capable.length) return { computer: agents.some((a: any) => isOnline(a.lastSeenAt)) ? 'none' : 'offline', browser, computerNoun };
    // The device's own consent: an agent that advertises its macOS permissions must have granted Accessibility AND Screen Recording.
    const consented = capable.filter((a: any) => { const p = agentPermissions(a); return !p || (p.ax && p.sr); });
    if (!consented.length) return { computer: 'no_consent', browser, computerNoun };
    return { computer: 'ready', browser, computerNoun };
  } catch {
    return { computer: 'none', browser: 'read', computerNoun: 'computer' };
  }
}

const BUILTIN_APP_NAMES: Record<string, string> = {
  google: 'Gmail / Google Calendar / Google Drive', microsoft: 'Outlook / Teams / OneDrive / SharePoint', slack: 'Slack', github: 'GitHub',
  x: 'X (Twitter)', asana: 'Asana', xero: 'Xero', plaid: 'bank accounts (Plaid)', telegram: 'Telegram', mac: 'iMessage',
};

/** The approval categories that ask (or hand off) first for this user. Never throws. */
async function askFirstLabels(userId: string): Promise<string[]> {
  try {
    const cats = await import('../action-rules/action-categories');
    const svc = await import('../action-rules/action-rules.service');
    const [{ rules }, policy] = await Promise.all([svc.loadRulesForRun(userId), svc.loadInstancePolicy()]);
    const out: string[] = [];
    for (const c of cats.ACTION_CATEGORIES) {
      if (c.id === 'mcp_write' || c.id === 'coding_work' || c.id === 'schedules' || c.id === 'agent_messages') continue; // not reachable by clicking in an app
      const rule = rules.find((r) => r.scope === 'category' && r.match === c.id);
      const asks = c.neverAutoApprovable || (rule ? rule.decision !== 'allow' : c.builtin !== 'allow') || !!policy.floors?.[c.id];
      if (asks) out.push(c.label);
    }
    return out;
  } catch {
    return [];
  }
}

const cache = new Map<string, { at: number; note: string }>();
const CACHE_MS = 60_000;
const NOTE_LOAD_TIMEOUT_MS = 1_500;

/** Test seam + called when the user changes the setting. */
export function invalidateFallbackNote(userId?: string): void {
  if (userId) cache.delete(userId); else cache.clear();
}

export async function loadFallbackContext(userId: string): Promise<FallbackContext> {
  const { getConnectorPrefs } = await import('./connector-prefs');
  const { connectedBuiltinsFor } = await import('./connector-catalog');
  const [prefs, devices, builtins, servers, askFirst] = await Promise.all([
    getConnectorPrefs(userId),
    fallbackDevices(userId),
    connectedBuiltinsFor(userId).catch(() => new Set<string>()),
    import('../user-mcp/user-mcp.store').then((m) => m.listUserServers(userId)).catch(() => []),
    askFirstLabels(userId),
  ]);
  const connectedApps = [
    ...[...builtins].map((id) => BUILTIN_APP_NAMES[id]).filter(Boolean),
    ...servers.filter((s) => s.enabled).map((s) => `${s.name} (MCP)`),
  ];
  return { mode: prefs.fallback, computer: devices.computer, computerNoun: devices.computerNoun, browser: devices.browser, connectedApps, askFirst };
}

/** The note for one chat turn (cached 60 s per user). '' for anonymous turns. Never throws. */
export async function connectorFallbackNoteFor(userId: string | null | undefined): Promise<string> {
  if (!userId || userId === 'anonymous') return '';
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.note;
  try {
    // Bounded like the user-MCP run load: a slow store means this turn simply has no note.
    let timer: NodeJS.Timeout | undefined;
    const ctx = await Promise.race([
      loadFallbackContext(userId),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), NOTE_LOAD_TIMEOUT_MS); (timer as any).unref?.(); }),
    ]).finally(() => clearTimeout(timer));
    if (!ctx) return '';
    const note = buildConnectorFallbackNote(ctx);
    cache.set(userId, { at: Date.now(), note });
    if (cache.size > 5_000) cache.delete(cache.keys().next().value as string);
    return note;
  } catch {
    return '';
  }
}
