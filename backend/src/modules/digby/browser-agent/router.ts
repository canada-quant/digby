/**
 * Browser driver router — REASONS which browser to use (no hardcoded triggers).
 *
 * Availability gates the choice first:
 *   - Cloud (BrightData via the Digby MCP gateway) is always available.
 *   - Local (the user's Mac) is available only when a paired Digby agent is online
 *     and new enough to run the browser (agentVersion ≥ 0.2.0).
 *   - Computer (the user's REAL desktop — their everyday browser with its existing
 *     logins, Mail, any installed app, driven by screenshots + clicks/keys via the
 *     computer agent) is available when the same paired Mac is online at agent
 *     ≥ 0.3.0 AND the vision model is configured (2026-09-09 — owner: "full
 *     computer use… uses whatever browser or common apps the user already uses").
 *
 * When ONLY cloud is available, that's the answer. Otherwise GLM-5.3 reasons
 * about the task and the destinations' strengths and picks one — there are NO
 * keyword/trigger lists. The model is told what each destination is good at and
 * decides which fits the user's request. A 'computer' pick is a HANDOFF: the
 * glm-loop runs the computer agent instead of a browser driver.
 */

import logger from '../../../utils/logger';
import { PROXY_DISPLAY_NAME } from '../proxy-brand';
import { isOnline } from '../imessage/imessage.service';
import { advertisesCapabilities, hasCapability } from '../imessage/agent-capabilities';
import { computerAgentStatus, computerUseAvailable, noPairedAgentStatus, type DesktopPlatformHint } from '../computer-agent/availability';
import { visionConfigured } from '../computer-agent/vision-client';
import { CloudBrowserDriver } from './cloud-driver';
import { LocalBrowserDriver } from './local-driver';
import { HostedBrowserDriver } from './hosted-driver';
import { DesktopSidebarDriver } from './desktop-sidebar-driver';
import {
  clientBrowserDisplayName,
  DesktopSidebarPresence,
  getActiveClientContext,
  getBrowserRoutingPreference,
  isClientBrowserPlatformMobile,
  selectDesktopSidebarClient,
} from './desktop-sidebar-relay';
import { BROWSER_SERVICE_ENABLED, sessionBrowserAvailable } from './session-browser-client';
import { glmChat, glmConfigured, stripThink } from './glm-client';
import { BrowserDriver, BrowserTarget } from './types';
import { decide, decisionMode, decisionThreshold, recordDecisionOutcome } from '../platform/decision-gate';
import type { DecideResult } from '../platform/decision-gate';

/** Minimum agent version that ships the local Playwright browser (legacy Mac gate). */
const MIN_LOCAL_BROWSER_VERSION = [0, 2, 0];

function versionAtLeast(version: string | null | undefined, min: number[]): boolean {
  if (!version) return false;
  const parts = String(version).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < min.length; i++) {
    const a = parts[i] ?? 0;
    if (a > min[i]) return true;
    if (a < min[i]) return false;
  }
  return true; // equal
}

/** A browser driver was chosen (cloud, hosted, desktop sidebar, or the Mac's Digby browser profile). */
export interface BrowserDriverSelection {
  driver: BrowserDriver;
  kind: 'cloud' | 'local' | 'hosted' | 'desktop';
  reason: string;
  /** Human-readable local (paired-Mac) browser availability at selection time —
   *  surfaced to the UI/tool caller (feedback 2027d98d). */
  localStatus?: string;
  /** Ticket e6b16c4e: identity of the paired agent that drove the LOCAL driver,
   *  when kind === 'local' — lets the caller re-read the device's presence at
   *  result time instead of repeating a selection-time 'connected' that may be
   *  minutes stale (a Windows agent that died mid-task still read 'connected'). */
  localAgentId?: string;
}

/** The router chose the user's REAL desktop: the glm-loop hands the task to
 *  the computer agent (computer-agent/computer-loop.ts) — no browser driver. */
export interface ComputerHandoffSelection {
  driver: null;
  kind: 'computer';
  reason: string;
  localStatus?: string;
  /** computerAgentStatus() line at selection time. */
  computerStatus: string;
}

export type DriverSelection = BrowserDriverSelection | ComputerHandoffSelection;

/** Short relative-age line for the local-status diagnostics. */
function lastSeenAgo(lastSeenAt: Date | null | undefined): string {
  if (!lastSeenAt) return 'never seen online';
  const mins = Math.max(0, Math.round((Date.now() - new Date(lastSeenAt).getTime()) / 60000));
  if (mins < 1) return 'last seen just now';
  if (mins < 60) return `last seen ${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `last seen ${hours} h ago`;
  return `last seen ${Math.round(hours / 24)} d ago`;
}

/**
 * Human-readable local-browser availability (feedback 2027d98d). The old cloud
 * fallback said only "no Digby browser is connected", so a user with a paired
 * Mac could not tell WHY the local browser was skipped — not paired, offline,
 * or too old (the local Playwright browser needs app v0.2.0+).
 */
/**
 * The local-driver availability gate as ONE reusable predicate (UI Phase 6a):
 * exactly the check selectBrowserDriver / selectLocalFallbackDriver apply —
 * paired agent online AND version ≥ 0.2.0. Exported so status surfaces (the
 * imessage /status endpoint → Connected-instances "Browser:" row) report the
 * SAME availability the router actually routes on, instead of re-deriving it.
 */
export function localBrowserAvailable(agent: {
  agentVersion?: string | null;
  lastSeenAt?: Date | null;
  platform?: string | null;
  capabilities?: readonly string[] | null;
} | null): boolean {
  if (!agent || !isOnline(agent.lastSeenAt)) return false;
  // W0 capability handshake (2026-09-25): an advertising agent answers from
  // its advertisement; a legacy Mac row keeps the historical version gate.
  if (advertisesCapabilities(agent)) return hasCapability(agent, 'browser');
  return versionAtLeast(agent.agentVersion, MIN_LOCAL_BROWSER_VERSION);
}

export function localBrowserStatus(agent: {
  agentVersion?: string | null;
  lastSeenAt?: Date | null;
  platform?: string | null;
  capabilities?: readonly string[] | null;
} | null, platformHint?: DesktopPlatformHint): string {
  if (!agent) {
    return noPairedAgentStatus(platformHint, 'let Digby drive your own logged-in browser');
  }
  const isWindows = agent.platform === 'windows';
  if (!isOnline(agent.lastSeenAt)) {
    return isWindows
      ? `offline — your paired Windows PC is ${lastSeenAgo(agent.lastSeenAt)} (open the Digby app to reconnect)`
      : `offline — your paired Mac is ${lastSeenAgo(agent.lastSeenAt)} (open the Digby Mac app to reconnect)`;
  }
  // W0 handshake: an advertising agent answers from its advertisement.
  if (advertisesCapabilities(agent)) {
    if (hasCapability(agent, 'browser')) {
      return `connected (${isWindows ? 'Windows agent' : 'Mac app'} v${agent.agentVersion || 'unknown'})`;
    }
    return `connected — this ${isWindows ? 'Windows PC' : 'Mac'} does not offer the local browser (capabilities: ${(agent.capabilities || []).join(', ') || 'none'})`;
  }
  if (!versionAtLeast(agent.agentVersion, MIN_LOCAL_BROWSER_VERSION)) {
    return `connected but too old — Mac app v${agent.agentVersion || 'unknown'}; the local browser needs v${MIN_LOCAL_BROWSER_VERSION.join('.')} or newer (update the Digby Mac app)`;
  }
  return `connected (Mac app v${agent.agentVersion || 'unknown'})`;
}

/**
 * Multi-Mac (owner 2026-09-24): aggregate the local-browser availability of ALL
 * paired Macs. "Too old" excludes only THAT Mac, never the whole surface — a
 * MacBook Pro on v0.1.9 next to a Mac mini on v0.4.1 reads as "available on
 * 'Mac mini'; 'MacBook Pro' is too old". The single-agent localBrowserStatus
 * above stays the per-device line (status payloads render it per Mac).
 */
export function localBrowserStatusMulti(
  agents: { id: string; label?: string | null; deviceName?: string | null; agentVersion?: string | null; lastSeenAt?: Date | null; platform?: string | null; capabilities?: readonly string[] | null }[] | null | undefined,
  platformHint?: DesktopPlatformHint,
): string {
  if (!agents || agents.length === 0) return localBrowserStatus(null, platformHint);
  if (agents.length === 1) return localBrowserStatus(agents[0]);
  const name = (a: typeof agents[0]) => a.label || a.deviceName || 'Mac';
  // W1 (2026-09-25): capability-aware per-device parts — an advertising agent
  // answers from its advertisement (mirrors localBrowserStatus and the gate the
  // router routes on); a legacy row keeps the historical version line. The
  // aggregate shape and the 'no usable Mac browser' prefix are unchanged.
  const parts = agents.map((a) => {
    if (!isOnline(a.lastSeenAt)) return `'${name(a)}': ${lastSeenAgo(a.lastSeenAt)} (offline)`;
    if (advertisesCapabilities(a)) {
      return hasCapability(a, 'browser')
        ? `'${name(a)}': connected (v${a.agentVersion || 'unknown'})`
        : `'${name(a)}': no browser capability (capabilities: ${(a.capabilities || []).join(', ') || 'none'})`;
    }
    if (!versionAtLeast(a.agentVersion, MIN_LOCAL_BROWSER_VERSION)) {
      return `'${name(a)}': too old (v${a.agentVersion || 'unknown'} < ${MIN_LOCAL_BROWSER_VERSION.join('.')})`;
    }
    return `'${name(a)}': connected (v${a.agentVersion || 'unknown'})`;
  });
  const anyUsable = agents.some((a) => isOnline(a.lastSeenAt) && localBrowserAvailable(a));
  return anyUsable
    ? `connected — ${parts.join('; ')}`
    : `no usable Mac browser — ${parts.join('; ')}`;
}

/**
 * Ticket e6b16c4e: re-read the LOCAL driver device's presence at RESULT time.
 * A browser session can outlive its device — the incident's Windows agent
 * answered one poll at selection, died mid-task, and the result header still
 * said 'connected (Windows agent v0.9.0)' over a wall of timeouts. The
 * glm-loop calls this when assembling its result: pass the agent id the router
 * stamped on the selection (selection.localAgentId) and get the CURRENT
 * per-device status line. Null (agent deleted, lookup error) keeps the
 * selection-time line — a degraded re-read must never blank the header.
 */
export async function freshLocalBrowserStatus(agentId: string, fallback: string): Promise<string> {
  try {
    const { findAgentById } = await import('../imessage/imessage.service');
    const agent = await findAgentById(agentId);
    return agent ? localBrowserStatus(agent) : fallback;
  } catch {
    return fallback;
  }
}

const CLOUD_DESC =
  'CLOUD browser (' + PROXY_DISPLAY_NAME + '): a hosted browser in the cloud with residential proxies and ' +
  'anti-bot handling. Best for PUBLIC websites, research, scraping, sites that block datacenter ' +
  'traffic, or anything that does NOT require the user to be logged in. It has no access to the ' +
  "user's personal accounts, cookies, or private sessions.";

/** Ticket 5f69fdc4 (second workstream, 2026-11-03): name the CLOUD
 *  destination's real INTERACTION CEILING in the routing surface.
 *
 *  Measured waste this removes: with CLOUD_BROWSER_CDP off (the production
 *  default) the router offered CLOUD for an interaction-needing task, the
 *  first click came back 'disabled-by-config', and only then did the glm-loop
 *  re-route to a paired Mac (b346ce80) — a wasted round trip plus a refusal
 *  the user reads as a failure. No destination description ever mentioned that
 *  cloud could not click, so the reasoning router had no way to know.
 *
 *  The ceiling comes from the DRIVER's own interactionCapability(), never a
 *  second read of the env: this project has twice been bitten by two
 *  hand-kept copies of one predicate drifting apart, so the driver stays the
 *  single source of truth. */
const CLOUD_DESC_READ_ONLY =
  ' NOTE — NO INTERACTIVE CLOUD SESSION IN THIS DEPLOYMENT: the CLOUD browser here is ' +
  'READ-ONLY. It can navigate and read pages, but every click, type and scroll is refused. ' +
  'Do not choose it for a task that needs interaction when an interactive destination is offered.';

/** The other half of the same fact: interactive mode is ENABLED here. Stated
 *  as "enabled, established on the first navigate" rather than "working now",
 *  because at selection time no session exists yet — that is exactly as much
 *  as is knowable, and it is the widening this ticket asked for. */
const CLOUD_DESC_INTERACTIVE =
  ' Interaction is ENABLED in this deployment (one live browser per session, established on ' +
  'the first navigate): clicks, typing, scrolling and screenshots work within the session, so ' +
  'it also suits interactive tasks on public sites that need no login.';

/** One-line forms for the decision gate's compact criteria (≤200-char budget). */
const CLOUD_GATE_READ_ONLY = ' READ-ONLY here: no clicks/typing.';
const CLOUD_GATE_INTERACTIVE = ' Interactive here: clicks/typing enabled.';

/**
 * The cloud ceiling as knowable BEFORE any navigate (both one-liners, '' when
 * the driver cannot report). A fresh driver answers 'disabled-by-config' when
 * CLOUD_BROWSER_CDP is off, and 'unavailable' when interactive mode is enabled
 * but no live session has been established yet — only the first is a permanent
 * ceiling, so only it is described as read-only. Empty output is deliberate:
 * a test double or a driver without the optional method must not make us
 * assert a ceiling we did not measure.
 */
function cloudCeiling(): { desc: string; gate: string } {
  let cap: string | undefined;
  try {
    cap = new CloudBrowserDriver().interactionCapability?.();
  } catch {
    return { desc: '', gate: '' };
  }
  if (cap === 'disabled-by-config') return { desc: CLOUD_DESC_READ_ONLY, gate: CLOUD_GATE_READ_ONLY };
  if (cap) return { desc: CLOUD_DESC_INTERACTIVE, gate: CLOUD_GATE_INTERACTIVE };
  return { desc: '', gate: '' };
}

const LOCAL_DESC =
  "LOCAL browser (Digby's own browser on the user's Mac): a real Chromium running on the user's " +
  "computer under a persistent DIGBY profile — it stays signed in wherever the user logged in " +
  "THROUGH Digby before (a pop-out login persists for later tasks), and it can click, type and " +
  "scroll. It is NOT the user's everyday Chrome/Safari profile and does not inherit those logins " +
  '(UNLESS the caller explicitly requested per-task CDP-attach mode — then the task may run in a ' +
  'dedicated new tab of their everyday Chrome; the session reports which mode actually ran). ' +
  'Good for interactive web tasks, anti-bot pages, and sites the user has already connected here. ' +
  'It only works while their Mac is online.';

const COMPUTER_DESC =
  "COMPUTER (the user's real desktop): Digby sees the user's actual Mac/PC screen and clicks/types " +
  'like a person — in native installed apps (Mail, Calendar, Finder, Slack, Xcode, System Settings…) ' +
  'or in their separate everyday Chrome/Safari window. Choose COMPUTER ONLY when the task requires a ' +
  'native desktop app, reading/acting on their screen, or when the user EXPLICITLY names their ' +
  'separate browser/app/screen ("in my Chrome", "in Safari", "in my Mail", "what\'s on my screen", ' +
  '"on my Mac"). Do NOT choose COMPUTER for ordinary websites, web forms, onboarding portals, or ' +
  'web logins — DESKTOP or HOSTED handles those directly inside Digby without hijacking the user\'s screen.';

/** Ticket 8fe9429c — the observe-only COMPUTER description: a read-only
 *  worker's session cannot act on the desktop, so the router must not pick
 *  COMPUTER for an interactive task in that mode — only for looking (reading
 *  the screen / a desktop app's contents). */
const COMPUTER_DESC_OBSERVE =
  "COMPUTER (the user's real desktop, CAMERA-ONLY for this session): Digby can SEE the user's " +
  'actual screen and READ what is on it (their everyday browser, any installed app, dialogs, ' +
  'Terminal output) but CANNOT click, type, press keys, scroll, open or quit apps — this session ' +
  'is observe-only, so every input action is refused by the harness. Choose it ONLY when the task ' +
  'is to LOOK at the screen or read something displayed there (read the Terminal window, check ' +
  "what's open, verify an app's state). If the task needs to ACT on the desktop, do NOT choose " +
  'COMPUTER — choose cloud or local and report the limitation.';

// One-sentence summaries of the three *_DESC blocks for the decision gate's
// CHOICE criteria (purpose 'browser_driver'; ≤ 200 chars each — the gate
// reads a small state, not the full routing prompt).
const CLOUD_GATE_SUMMARY =
  "Hosted cloud browser with residential proxies and anti-bot handling: public websites, research and scraping; no access to the user's accounts, cookies or private sessions.";
const LOCAL_GATE_SUMMARY =
  "Digby's own Chromium on the user's Mac (persistent Digby profile, signed in wherever the user logged in through Digby): clicks, types, scrolls; not their everyday browser.";
const COMPUTER_GATE_SUMMARY =
  "The user's real desktop seen and driven like a person: ONLY for native desktop apps, reading their screen, or when they explicitly name their separate Chrome/Safari/app/screen — never hijack for plain web forms.";

/** Ticket ea3ad8a8 — the HOSTED hardened browser: Digby's own pinned-Chromium
 *  container, ONE persistent context per session (own cookies/cache, saved
 *  across runs). The destination for users with NO paired desktop agent. */
const HOSTED_DESC =
  'HOSTED browser (Digby\u2019s own persistent In-App Cloud Browser in Digby\u2019s cloud, cookies/localStorage ' +
  'saved across tasks + ' + PROXY_DISPLAY_NAME + ' residential auto-escalation + 1-click live takeover & private credential form): ' +
  'a real interactive Chromium that can click, type, select dropdowns, scroll, switch tabs, and fill multi-step ' +
  'forms directly inside Digby\u2019s Browser panel without taking over the user\u2019s desktop. Prefer HOSTED ' +
  'for interactive web tasks, forms, onboarding portals, and sites needing a login whenever DESKTOP is not open.';

const HOSTED_GATE_SUMMARY =
  "Digby's persistent In-App Cloud Browser (real Chromium, saved cookies, live takeover & credential form): best choice for interactive web tasks, forms, and portals when desktop sidebar is not open.";

function desktopLabelFor(client: DesktopSidebarPresence | null): string {
  if (!client) return 'Digby In-App Browser';
  return clientBrowserDisplayName(client.platform, client.deviceName);
}

function desktopDescFor(client: DesktopSidebarPresence | null): string {
  const plat = client?.platform || 'mac';
  const label = desktopLabelFor(client);
  if (isClientBrowserPlatformMobile(plat)) {
    return (
      `DESKTOP / IN-APP browser (${label}, the native browser embedded right inside the user's active Digby mobile app): ` +
      'runs natively on their phone/tablet with their real local IP, persistent local cookies, and instant 1-tap touch takeover ' +
      '(automatically hands off to Cloud Browser if they lock their phone mid-run). It can click, type, select dropdowns, fill forms, ' +
      'press keys, scroll, and snapshot pages. Choose DESKTOP by default for web browsing, forms, anti-bot pages, and logins when the user is on their phone/tablet.'
    );
  }
  return (
    `DESKTOP sidebar browser (${label} — the real native multi-tab Safari/WebKit browser embedded right inside the user's open Digby macOS app): ` +
    "runs natively on the user's Mac with their real residential IP, real Safari TLS/WebKit fingerprint, persistent local cookies, " +
    'and instant 1-click native takeover right beside the chat (zero proxy cost, zero streaming lag, bypasses datacenter anti-bot blocks). ' +
    'It can click, type, select dropdowns, fill forms, press keys, scroll, switch tabs, and snapshot pages. Choose DESKTOP by default for ' +
    'ALL web browsing, form filling, onboarding portals, anti-bot pages, and web logins — unless the user explicitly asks for another native ' +
    'desktop app or their separate Chrome/Safari window (choose COMPUTER) or explicit Chrome CDP-attach (choose LOCAL).'
  );
}

function desktopGateSummaryFor(client: DesktopSidebarPresence | null): string {
  const plat = client?.platform || 'mac';
  if (isClientBrowserPlatformMobile(plat)) {
    return `Native ${desktopLabelFor(client)} embedded in the user's active Digby mobile app: real local IP, persistent cookies, instant touch takeover; #1 default for interactive web tasks on mobile.`;
  }
  return "Native Safari/WebKit In-App Browser embedded in the user's open Digby macOS app sidebar: real IP, native cookies, forms/dropdowns, instant live takeover; #1 default for all web browsing & forms on Mac.";
}

const DRIVER_GATE_INSTRUCTIONS =
  'Which destination should run this browser/computer task? ' +
  'Choose desktop first whenever the user\u2019s native Digby In-App Browser (Mac sidebar or active iOS/Android app) is available for web browsing, forms, portals, logins, or anti-bot pages; ' +
  'choose hosted (Digby\u2019s persistent In-App Cloud Browser) when desktop is unavailable for interactive web tasks, forms, portals, or logins without hijacking the user\u2019s Mac screen; ' +
  'choose cloud for public read-only web tasks needing no login; ' +
  'choose local for paired-computer Playwright tasks or explicit Chrome CDP-attach; ' +
  'choose computer ONLY when the task requires a native desktop app, reading/acting on their screen, or when they explicitly name their separate Chrome/Safari/app/screen/Mac.';

/**
 * Reason about which driver fits. Returns the chosen driver, its kind, and a short
 * human-readable reason (surfaced to the UI). Falls back to cloud on any error.
 */
export async function selectBrowserDriver(userId: string, message: string, opts: { attach?: boolean; device?: string; target?: BrowserTarget; computerInputMode?: 'full' | 'observe'; sessionKey?: string; machineTriggered?: boolean; preferredClientId?: string; chatId?: string | null; platformHint?: DesktopPlatformHint } = {}): Promise<DriverSelection> {
  // ── Availability ──────────────────────────────────────────────────────────
  let localAgentId: string | null = null;
  let localAgentVersion: string | null = null;
  let localStatus: string;
  let computerStatus = '';
  let computerOk = false;
  try {
    // Multi-Mac (owner 2026-09-24): reason over ALL paired Macs. The local
    // browser routes through selectAgent WITH a capability gate — an
    // online-but-too-old Mac excludes only itself, never the surface: a
    // capable sibling serves instead (default Mac preferred). Computer use
    // keeps its own capable-Mac pool below (same invariant, separately gated
    // on Mac app ≥ 0.3.0 + server-side vision).
    const { selectAgent, listAgents, agentDisplayName } = await import('../imessage/imessage.service');
    // The local-browser capability gate (online + Mac app ≥ 0.2.0, OR an
    // advertised browser capability — W0 handshake 2026-09-25): selectAgent
    // applies it to the default/sibling fallover, so an incapable default
    // with a capable sibling routes the LOCAL driver to the sibling.
    const localGate = {
      capable: (a: { agentVersion?: string | null; platform?: string | null; capabilities?: readonly string[] | null }) => localBrowserAvailable(a),
      reason: (a: { agentVersion?: string | null; platform?: string | null; capabilities?: readonly string[] | null }) =>
        localBrowserAvailable(a)
          ? ''
          : advertisesCapabilities(a)
            ? `no browser capability advertised (capabilities: ${(a.capabilities || []).join(', ') || 'none'})`
            : `too old (v${a.agentVersion || 'unknown'} < ${MIN_LOCAL_BROWSER_VERSION.join('.')})`,
      surface: 'the local browser',
    };
    const selection = await selectAgent(userId, opts.device, localGate);
    const agent = selection.agent;
    // Zero Macs paired → the canonical not-connected line (feedback 2027d98d
    // wording, pinned by tests); a targeting failure (offline/unknown device)
    // → the selection's own error, which names the devices.
    localStatus = !agent && selection.note === 'no paired Mac'
      ? localBrowserStatus(null, opts.platformHint)
      : selection.agent
        ? localBrowserStatus(selection.agent) + (selection.note && selection.note !== 'the paired Mac' ? ` [${selection.note}]` : '')
        : (selection.error || localBrowserStatus(null, opts.platformHint));
    if (agent && localBrowserAvailable(agent)) {
      localAgentId = agent.id;
      localAgentVersion = agent.agentVersion ?? null;
    }
// Computer use: any capable Mac (default Mac preferred, then the most
    // recently online capable one) — the same gate the computer driver applies.
    const allMacs = await listAgents(userId);
    const capable = allMacs.filter((a) => computerUseAvailable(a));
    const computerAgent = capable.find((a) => a.isDefault) ?? capable[0] ?? null;
    computerStatus = computerAgent
      ? computerAgentStatus(computerAgent) + (allMacs.length > 1 && computerAgent ? ` [device: '${agentDisplayName(computerAgent)}']` : '')
      : (allMacs.length > 0
        ? `no capable Mac for computer use — ${allMacs.map((a) => `'${agentDisplayName(a)}' ${computerAgentStatus(a)}`).join('; ')}`
        : computerAgentStatus(null));
    computerOk = !!computerAgent && (await visionConfigured());
  } catch (e: any) {
    logger.warn(`browser router: agent lookup failed: ${e?.message || e}`);
    localStatus = 'unknown — could not check your paired Mac (the lookup failed)';
  }

  const cloud = (): BrowserDriverSelection => ({
    driver: new CloudBrowserDriver(),
    kind: 'cloud',
    reason: localAgentId
      ? 'This task suits the cloud browser (public web / no personal login needed).'
      : 'Using the cloud browser — no usable local Mac browser for this task (see the local-browser status line).',
    localStatus,
  });

  // ── Hosted hardened browser (ticket ea3ad8a8) ────────────────────────────
  // Probe hosted availability BEFORE finalizing desktopClient so an active
  // plain-web user (`surface === 'web'`) in Auto mode can stay in their active
  // browser tab via Cloud Browser instead of invisibly driving an unattended
  // phone or Mac elsewhere.
  let hostedOk = false;
  try {
    if (BROWSER_SERVICE_ENABLED() && opts.sessionKey) {
      hostedOk = await sessionBrowserAvailable(opts.sessionKey);
    }
  } catch { /* probe failure = unavailable, fall through to the other drivers */ }

  // ── Native In-App Client Browser (macOS Digby.app / iOS WKWebView / Android WebView) ──
  // Only offered for user-interactive runs (never hijack a visible device
  // browser during a background cron/machine wake) and when not explicitly
  // targeting a different paired computer or Chrome CDP-attach.
  let desktopClient: DesktopSidebarPresence | null = null;
  let userRoutingPref: { mode: 'auto' | 'cloud' | 'client'; clientId?: string } = { mode: 'auto' };
  let activeWebPrefersHosted = false;
  try {
    if (!opts.machineTriggered && !opts.attach && (!opts.device || opts.target === 'in_app')) {
      const [pref, activeCtx] = await Promise.all([
        getBrowserRoutingPreference(userId),
        getActiveClientContext(userId, opts.chatId),
      ]);
      userRoutingPref = pref;
      const explicitTarget = opts.target && opts.target !== 'auto' ? opts.target : null;
      if (pref.mode === 'cloud' && !explicitTarget && !opts.preferredClientId) {
        // User explicitly pinned Cloud Browser in routing settings.
        desktopClient = null;
      } else if (pref.mode === 'client' && pref.clientId && !explicitTarget) {
        desktopClient = await selectDesktopSidebarClient(userId, {
          preferredClientId: pref.clientId,
          chatId: opts.chatId,
        });
      } else if (
        pref.mode === 'auto' &&
        !explicitTarget &&
        !opts.preferredClientId &&
        activeCtx?.surface === 'web' &&
        hostedOk
      ) {
        // User is messaging from a plain Web tab (not inside Digby.app or
        // mobile) and Cloud Browser is ready right inside their tab — keep the
        // live browser in front of them instead of driving an unattended device.
        activeWebPrefersHosted = true;
        desktopClient = null;
      } else {
        desktopClient = await selectDesktopSidebarClient(userId, {
          preferredClientId: opts.preferredClientId || activeCtx?.browserClientId,
          chatId: opts.chatId,
        });
      }
    }
  } catch { /* presence check failed — fall through cleanly */ }
  const desktopOk = desktopClient !== null;
  const desktop = (reason?: string): BrowserDriverSelection => {
    const plat = desktopClient?.platform || 'mac';
    const isMobile = isClientBrowserPlatformMobile(plat);
    const label = desktopLabelFor(desktopClient);
    const defaultReason = isMobile
      ? `Using your native ${label} (real local IP & cookies, instant touch takeover).`
      : `Using your native ${label} (real Safari/WebKit, your local IP & cookies, instant native takeover).`;
    return {
      driver: new DesktopSidebarDriver(userId, {
        ...(desktopClient?.clientId ? { targetClientId: desktopClient.clientId } : {}),
        platform: plat,
      }),
      kind: 'desktop',
      reason: reason || defaultReason,
      localStatus,
    };
  };
  const hosted = (): BrowserDriverSelection => ({
    driver: new HostedBrowserDriver(opts.sessionKey!),
    kind: 'hosted',
    reason: activeWebPrefersHosted
      ? 'Using Digby\u2019s persistent In-App Cloud Browser right in your active web tab (sign in once, stay signed in).'
      : userRoutingPref.mode === 'cloud'
        ? 'Using Digby\u2019s persistent In-App Cloud Browser (your preferred browser setting).'
        : 'Using Digby\u2019s own hosted browser — a persistent, isolated session for this chat (sign in once, stay signed in).',
    localStatus,
  });
  const local = (reason: string): BrowserDriverSelection => ({
    driver: new LocalBrowserDriver(localAgentId!, localAgentVersion, opts.attach === true), kind: 'local', reason, localStatus,
    // e6b16c4e: the caller re-reads this device's presence at result time so a
    // mid-task death surfaces as 'offline', not a stale selection-time 'connected'.
    localAgentId: localAgentId ?? undefined,
  });
  const computer = (reason: string): ComputerHandoffSelection => ({
    driver: null, kind: 'computer', reason, localStatus, computerStatus,
  });

  // ── Explicit target override (caller/user asked for a specific surface) ──
  // Deterministic: skips GLM / decision-gate guesswork and guarantees `in_app`
  // or `cloud` NEVER hijack the user's Mac screen via computer_task.
  const target = opts.target && opts.target !== 'auto' ? opts.target : null;
  if (target === 'in_app') {
    if (desktopOk) return desktop(`Using your native ${desktopLabelFor(desktopClient)} (requested in-app target).`);
    if (hostedOk) return { ...hosted(), reason: 'Using Digby\u2019s server-side Cloud Browser (native Digby app right-hand sidebar browser is not connected; opens in the chat Browser tab, not the native macOS right-hand sidebar pane).' };
    if (localAgentId) return local('Using Digby\u2019s paired browser profile (in-app browser and hosted cloud browser unavailable).');
    return cloud();
  }
  if (target === 'cloud') {
    if (hostedOk) return { ...hosted(), reason: 'Using Digby\u2019s persistent In-App Cloud Browser (requested cloud target).' };
    return cloud();
  }
  if (target === 'local') {
    if (localAgentId) return local('Using Digby\u2019s paired computer browser (requested local target).');
    if (desktopOk) return desktop(`Paired local Playwright browser unavailable — using your native ${desktopLabelFor(desktopClient)}.`);
    if (hostedOk) return { ...hosted(), reason: 'Paired local browser unavailable — using Digby\u2019s persistent In-App Cloud Browser.' };
    return cloud();
  }
  if (target === 'computer') {
    if (computerOk) return computer('Using your computer directly (requested computer target).');
    if (desktopOk) return desktop(`Computer use unavailable — using your native ${desktopLabelFor(desktopClient)} instead.`);
    if (hostedOk) return { ...hosted(), reason: 'Computer use unavailable — using Digby\u2019s persistent In-App Cloud Browser instead.' };
    if (localAgentId) return local('Computer use unavailable — using Digby\u2019s paired browser instead.');
    return cloud();
  }

  // Only cloud/hosted/desktop available (no paired LaunchAgent Mac) → prefer
  // the live native macOS sidebar browser first, then hosted, then cloud.
  if (!localAgentId && !computerOk) {
    if (desktopOk) return desktop();
    if (hostedOk) return hosted();
    return cloud();
  }

  // A Mac is paired → reason. If GLM is unavailable, prefer Digby's in-app
  // browser (native desktop sidebar when open, else hosted Cloud Browser when
  // available, else the paired Mac browser, else computer use).
  if (!(await glmConfigured())) {
    if (desktopOk) return desktop();
    if (hostedOk) return hosted();
    return localAgentId
      ? local('Your Mac browser is connected, so using it.')
      : computer('Your Mac is connected (computer use), so using it.');
  }

  const options: string[] = [];
  // 8fe9429c: an observe-only session describes the COMPUTER destination with
  // its camera-only ceiling so the router (GLM / decision gate) cannot pick it
  // for an interactive desktop task — the capability limit is named up front.
  const computerDesc = opts.computerInputMode === 'observe' ? COMPUTER_DESC_OBSERVE : COMPUTER_DESC;
  // 5f69fdc4: the same treatment for CLOUD — its real interaction ceiling is
  // named up front, so an interaction-needing task is not routed into a
  // read-only driver (and, when interaction IS enabled, the interactive
  // capability is visible to the choice).
  const ceiling = cloudCeiling();
  if (desktopOk) options.push(desktopDescFor(desktopClient));
  if (localAgentId) options.push(LOCAL_DESC);
  options.push(CLOUD_DESC + ceiling.desc);
  if (hostedOk) options.push(HOSTED_DESC);
  if (computerOk) options.push(computerDesc);
  const allowed = [desktopOk ? '"desktop"' : null, localAgentId ? '"local"' : null, '"cloud"', hostedOk ? '"hosted"' : null, computerOk ? '"computer"' : null].filter(Boolean).join('|');

  // Decision gate (2026-09-24, purpose 'browser_driver'): a typed CHOICE over
  // the SAME available destinations before the 30 s GLM reasoning call.
  // shadow = ask, then let GLM choose as before and record GLM's pick next to
  // the gate's; act = route on a confident pick — never to a destination that
  // is not actually available (the same guard the GLM path applies). The gate
  // can only remove work: any error here falls through to the GLM path.
  let gate: DecideResult | null = null;
  // E6 (2026-09-25): SHADOW runs the gate CONCURRENTLY with the GLM call (the
  // nlp.ts pattern) — the 2026-09-24 site awaited decide() in every mode and
  // added the readout's ~0.8 s to a user-facing path for a row that only gets
  // compared afterwards. Only ACT awaits first (a confident pick skips GLM).
  // The outcome is recorded once BOTH have settled.
  let gatePending: Promise<DecideResult | null> | null = null;
  const settleGate = async (): Promise<DecideResult | null> => {
    if (gate) return gate;
    if (!gatePending) return null;
    gate = await gatePending.catch(() => null);
    gatePending = null;
    return gate;
  };
  try {
    const mode = decisionMode('browser_driver');
    if (mode !== 'off') {
      const criteria: Record<string, string> = {
        ...(desktopOk ? { desktop: desktopGateSummaryFor(desktopClient) } : {}),
        cloud: CLOUD_GATE_SUMMARY + ceiling.gate,
        ...(localAgentId ? { local: LOCAL_GATE_SUMMARY } : {}),
        ...(hostedOk ? { hosted: HOSTED_GATE_SUMMARY } : {}),
        ...(computerOk ? { computer: COMPUTER_GATE_SUMMARY } : {}),
      };
      const ask = decide(
        {
          task: message.slice(0, 2000),
          mac_browser_available: !!localAgentId,
          computer_use_available: computerOk,
          ...(desktopOk ? { desktop_sidebar_available: true } : {}),
          ...(hostedOk ? { hosted_browser_available: true } : {}),
        },
        { driver: { type: 'choice', instructions: DRIVER_GATE_INSTRUCTIONS, criteria } },
        { purpose: 'browser_driver', timeoutMs: 2000 },
      );
      if (mode === 'act') gate = await ask;
      else gatePending = ask;
      const pick = gate?.answers.driver;
      // E2 (2026-09-25): the RESULT's mode gates acting (an uncalibrated backend answers as 'shadow').
      if (gate?.mode === 'act' && pick && pick.type === 'choice' && pick.confidence >= decisionThreshold('browser_driver', 0.7)) {
        const choice = pick.choice;
        const available = (choice === 'desktop' && desktopOk) || choice === 'cloud' || (choice === 'local' && !!localAgentId) || (choice === 'hosted' && hostedOk) || (choice === 'computer' && computerOk);
        if (available) {
          recordDecisionOutcome(gate, 'browser_driver', { question: 'driver', actual: null, acted: true });
          logger.info(`browser router: decision gate chose ${choice} (confidence ${pick.confidence.toFixed(2)}) — skipping GLM reasoning`);
          if (choice === 'desktop') return desktop(`Using your native ${desktopLabelFor(desktopClient)} for this task (decision gate).`);
          if (choice === 'local') return local('Using your Mac browser for this task (decision gate).');
          if (choice === 'hosted') return hosted();
          if (choice === 'computer') return computer('Using your Mac directly (computer use) for this task (decision gate).');
          return { driver: new CloudBrowserDriver(), kind: 'cloud', reason: 'Using the cloud browser for this task (decision gate).', localStatus };
        }
        logger.debug(`browser router: decision gate chose "${choice}", which is not available — falling through to GLM`);
      }
    }
  } catch (e: any) {
    logger.debug(`browser router: decision gate failed open: ${e?.message || e}`);
  }

  try {
    const res = await glmChat({
      messages: [
        {
          role: 'system',
          content:
            'You route a task to the best available way of using a browser or computer for the user. ' +
            'Reason about the task; do NOT rely on specific keywords. Available destinations:\n\n' +
            options.map((d, i) => `${i + 1}. ${d}`).join('\n\n') + '\n\n' +
            (desktopOk ? `Prefer DESKTOP (your native ${desktopLabelFor(desktopClient)}) by default for ALL web browsing, form filling, onboarding portals, anti-bot pages, and web logins (user can watch live or take over in 1 tap/click). ` : '') +
            (hostedOk ? `${desktopOk ? 'When DESKTOP is not suitable, ' : 'Prefer '}HOSTED (Digby\u2019s persistent In-App Cloud Browser with saved logins, dropdown/form support, ${PROXY_DISPLAY_NAME} auto-escalation, and 1-click live takeover) for interactive web tasks, forms, onboarding portals, and web logins without taking over the user\u2019s desktop. ` : '') +
            'Choose CLOUD for public read-only web tasks where no login or form interaction is needed. ' +
            (ceiling.desc === CLOUD_DESC_INTERACTIVE
              // 5f69fdc4: interaction is enabled on cloud here, so an
              // interactive PUBLIC-site task has a second viable destination.
              // Without this clause the prompt pushed every interactive task
              // to LOCAL (or ground through a refusal first).
              ? 'Choose CLOUD also for interactive tasks on public sites that need no login — it can click, type and scroll. '
              : '') +
            (localAgentId ? 'Choose LOCAL for paired-computer Playwright tasks, explicit Chrome CDP-attach, or sites previously signed in through Digby\u2019s local profile. ' : '') +
            (computerOk ? 'Choose COMPUTER ONLY when the task requires a native desktop app (Mail, Finder, Xcode, Settings…), reading/acting on their screen, or when the user EXPLICITLY names their separate Chrome/Safari/app/screen/Mac — NEVER choose COMPUTER for ordinary websites, forms, or web portals that DESKTOP or HOSTED can handle inside Digby. ' : '') +
            `Respond with ONLY compact JSON: {"driver":${allowed},"reason":"<one short sentence>"}.`,
        },
        { role: 'user', content: `TASK:\n${message.slice(0, 2000)}` },
      ],
      reasoningEffort: 'high',
      maxTokens: 600,
      temperature: 0,
      timeout: 30000,
    });
    const raw = stripThink(res.content);
    const slice = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
    const parsed = JSON.parse(slice);
    const rawDriver = String(parsed.driver || '').trim().toLowerCase();
    let chosen: 'desktop' | 'local' | 'cloud' | 'computer' | 'hosted' =
      rawDriver === 'desktop' ? 'desktop'
        : rawDriver === 'local' ? 'local'
          : rawDriver === 'computer' ? 'computer'
            : rawDriver === 'hosted' ? 'hosted'
              : 'cloud';
    // Never route to a destination that isn't actually available (model drift).
    if (chosen === 'desktop' && !desktopOk) chosen = localAgentId ? 'local' : hostedOk ? 'hosted' : 'cloud';
    if (chosen === 'local' && !localAgentId) chosen = desktopOk ? 'desktop' : computerOk ? 'computer' : 'cloud';
    if (chosen === 'computer' && !computerOk) chosen = desktopOk ? 'desktop' : localAgentId ? 'local' : 'cloud';
    if (chosen === 'hosted' && !hostedOk) chosen = desktopOk ? 'desktop' : 'cloud';
    const reason = String(parsed.reason || '').trim() ||
      (chosen === 'desktop' ? `Using your native ${desktopLabelFor(desktopClient)} for this task.`
        : chosen === 'local' ? 'Using your Mac browser for this task.'
          : chosen === 'computer' ? 'Using your Mac directly (computer use) for this task.'
            : chosen === 'hosted' ? 'Using Digby\u2019s own hosted browser for this task.'
              : 'Using the cloud browser for this task.');
    logger.info(`browser router: chose ${chosen} — ${reason}`);
    // E6: the shadow gate settles here — after GLM — so it never delays the pick.
    recordDecisionOutcome(await settleGate(), 'browser_driver', { question: 'driver', actual: chosen, acted: false });
    if (chosen === 'desktop') return desktop(reason);
    if (chosen === 'local') return local(reason);
    if (chosen === 'hosted') return hosted();
    if (chosen === 'computer') return computer(reason);
    return { driver: new CloudBrowserDriver(), kind: 'cloud', reason, localStatus };
  } catch (e: any) {
    logger.warn(`browser router: reasoning failed, defaulting to the paired Mac: ${e?.message || e}`);
    if (desktopOk) {
      recordDecisionOutcome(await settleGate(), 'browser_driver', { question: 'driver', actual: 'desktop', acted: false, note: 'GLM reasoning failed — defaulted to the live Digby macOS sidebar browser' });
      return desktop();
    }
    const defaulted: 'local' | 'computer' = localAgentId ? 'local' : 'computer';
    recordDecisionOutcome(await settleGate(), 'browser_driver', { question: 'driver', actual: defaulted, acted: false, note: 'GLM reasoning failed — defaulted to the paired Mac' });
    return defaulted === 'local'
      ? local('Your Mac browser is connected, so using it.')
      : computer('Your Mac is connected (computer use), so using it.');
  }
}

/**
 * Mid-session escape hatch (feedback b346ce80): the cloud driver discovers a
 * BrightData zone-block only when a CDP navigate is refused — AFTER selection.
 * The glm-loop calls this to re-route to the user's paired Mac browser. Same
 * availability gate as selectBrowserDriver (online + version ≥ 0.2.0); returns
 * null when no usable local agent exists, so the session just carries on
 * read-only.
 */
export async function selectLocalFallbackDriver(userId: string, opts: { attach?: boolean; device?: string; sessionKey?: string | null; preferredClientId?: string; chatId?: string | null } = {}): Promise<BrowserDriverSelection | null> {
  try {
    // Prefer the user's live native Digby client browser (macOS sidebar / iOS / Android)
    // when open and no explicit device/Chrome-attach override was requested.
    if (!opts.attach && !opts.device) {
      const client = await selectDesktopSidebarClient(userId, {
        preferredClientId: opts.preferredClientId,
        chatId: opts.chatId,
      }).catch(() => null);
      if (client) {
        const isMobile = isClientBrowserPlatformMobile(client.platform);
        return {
          driver: new DesktopSidebarDriver(userId, { targetClientId: client.clientId, platform: client.platform }),
          kind: 'desktop',
          reason: isMobile
            ? `Switching to your live ${clientBrowserDisplayName(client.platform)} (real local network & touch takeover).`
            : 'Switching to your live Digby macOS sidebar browser (real Safari/WebKit on your Mac).',
          localStatus: isMobile
            ? `connected (${clientBrowserDisplayName(client.platform)})`
            : 'connected (Digby macOS native sidebar browser)',
        };
      }
    }
    // If no native sidebar is open and no explicit device/attach was asked,
    // prefer Digby's persistent hosted Cloud Browser when enabled and healthy.
    if (!opts.attach && !opts.device && opts.sessionKey && BROWSER_SERVICE_ENABLED() && (await sessionBrowserAvailable(opts.sessionKey).catch(() => false))) {
      return {
        driver: new HostedBrowserDriver(opts.sessionKey),
        kind: 'hosted',
        reason: 'Switching to Digby\u2019s persistent In-App Cloud Browser (fully interactive with saved logins & live takeover).',
        localStatus: 'hosted (Digby persistent In-App Cloud Browser)',
      };
    }
    // Multi-Mac: same device-aware selection as the primary route — INCLUDING
    // the capability gate, so mid-loop re-routing also finds the capable
    // sibling when the default Mac is online but too old.
    const { selectAgent } = await import('../imessage/imessage.service');
    // W1 (2026-09-25): the SAME capability gate as the primary route — an
    // advertising agent answers from its advertisement (a Windows agent
    // advertises 'browser'); a legacy Mac row keeps the version gate, so a
    // pre-handshake fleet re-routes exactly as before.
    const localGate = {
      capable: (a: { agentVersion?: string | null; platform?: string | null; capabilities?: readonly string[] | null }) => localBrowserAvailable(a),
      reason: (a: { agentVersion?: string | null; platform?: string | null; capabilities?: readonly string[] | null }) =>
        localBrowserAvailable(a)
          ? ''
          : advertisesCapabilities(a)
            ? `no browser capability advertised (capabilities: ${(a.capabilities || []).join(', ') || 'none'})`
            : `too old (v${a.agentVersion || 'unknown'} < ${MIN_LOCAL_BROWSER_VERSION.join('.')})`,
      surface: 'the local browser',
    };
    const selection = await selectAgent(userId, opts.device, localGate);
    const agent = selection.agent;
    if (agent && localBrowserAvailable(agent)) {
      return {
        driver: new LocalBrowserDriver(agent.id, agent.agentVersion, opts.attach === true),
        kind: 'local',
        reason: 'This task needs interaction (clicks/typing) the cloud browser cannot do from this server — switching to your Mac browser.',
        localStatus: localBrowserStatus(agent),
        // e6b16c4e: same result-time presence re-read contract as the primary route.
        localAgentId: agent.id,
      };
    }
  } catch (e: any) {
    logger.warn(`browser router: local fallback lookup failed: ${e?.message || e}`);
  }
  return null;
}
