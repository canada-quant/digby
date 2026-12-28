/**
 * Computer-use availability — the PURE leaf (no Redis/Prisma imports), shared by
 * the computer driver, the browser router's three-way choice, and the iMessage
 * /status endpoint, so every surface answers "can Digby drive this user's Mac
 * right now?" from ONE gate: paired agent online AND app ≥ 0.3.0 (the version
 * that ships the computer_* methods). The vision-model check lives with the
 * caller (vision-client.ts visionConfigured()) — it is server config, not the
 * Mac's state.
 *
 * Windows client W0 (2026-09-25): the gate is now CAPABILITY-AWARE. An agent
 * that advertises a capability set (agent-capabilities.ts handshake — a Windows
 * agent advertises ['browser','computer']) answers from the advertisement; a
 * legacy row (no advertisement = every pre-W0 Mac) keeps the exact historical
 * version gate, so the existing fleet sees zero change.
 */

import { isOnline } from '../imessage/imessage.service';
import { advertisesCapabilities, hasCapability, platformNoun } from '../imessage/agent-capabilities';

/** Minimum agent version that ships the computer_* methods (legacy Mac gate). */
export const MIN_COMPUTER_VERSION = [0, 3, 0];

/** W3 (Windows agent 0.9.0, 2026-09-25): UI Automation commands
 *  (computer_uia_tree / computer_uia_invoke) ship ONLY in the Windows agent
 *  0.9.0 — dispatched with this stricter gate, and the matching model tools
 *  are OFFERED only to agents this new. Lives in this PURE leaf so both the
 *  driver (dispatch gate) and the loop (tool/instruction offer gate) share
 *  ONE constant — and so test suites that mock ./driver still see it. */
export const UIA_DISPATCH_MIN_AGENT_VERSION = '0.9.0';

/** Ticket 8f173260 (Windows agent 0.9.2): `computer_paste` — set the OS
 *  clipboard and send the paste chord, so a long string arrives VERBATIM
 *  instead of being re-typed character by character. Typing a ~1500-char JS
 *  one-liner corrupted one character and the whole script silently no-op'd
 *  (dispatch ct_bbdbd81c7f52b776); the browser console also opens its
 *  autocomplete popup mid-typing, which a paste never triggers.
 *
 *  Windows-ONLY, and version-gated exactly like the UIA pair: the tool is
 *  OFFERED only to agents that can claim it, and DISPATCHED under the same
 *  floor — an older agent would requeue the command and burn the 45 s broker
 *  timeout on a misleading "did not respond" error (review B1, the main-line change).
 *  Lives in this PURE leaf so the driver (dispatch gate) and the loop
 *  (tool/instruction offer gate) share ONE constant. */
export const PASTE_DISPATCH_MIN_AGENT_VERSION = '0.9.2';

/** AGT-6 (public 2bc1ee4 / #111, ported 2026-11-20): the macOS agent's
 *  accessibility element list (screenshot frames carrying `elements`, read by
 *  the bundled digby-ax helper) and the `computer_ax_action` command ship
 *  TOGETHER in the first Mac agent release built from that code — 0.9.26
 *  (0.9.25 is the last published agent, and the DMG-bundled 0.6.3 predates it;
 *  neither sends elements). The loop accepts a Mac frame's elements only from
 *  an agent this new, and the driver dispatches computer_ax_action under the
 *  same floor, so a multi-Mac account's older clone never claims it and a
 *  build that forgot the version bump stays screenshot-only rather than
 *  half-enabled. Release steps: docs/IMESSAGE_AGENT.md (AGT-6). Windows
 *  element actions ride computer_uia_invoke under UIA_DISPATCH_MIN_AGENT_VERSION. */
export const AX_ACTION_DISPATCH_MIN_AGENT_VERSION = '0.9.26';

/** 6e72d4f4 (2026-12-01): the macOS agent's per-call capture-target param
 *  (computer_screenshot `captureDisplay`) and the full display list on the
 *  screenshot observation (`displays`, `frontmostWindowFrame`,
 *  `captureWarning`, `captureTarget`) ship TOGETHER in Mac agent 0.9.31. The
 *  loop threads a requested target to every screenshot dispatch and renders
 *  the display list only for agents this new; an older clone silently ignores
 *  the param (its `computer_screenshot` handler took no params), so the loop
 *  ALSO warns the model when a target was requested but the agent is too old
 *  — a silent no-op would read as "the capture target feature does not
 *  work". Windows never gets it (its capture path is display-less). */
export const CAPTURE_TARGET_DISPATCH_MIN_AGENT_VERSION = '0.9.31';

/** 6e72d4f4: may this device honor a per-call capture target / carry the full
 *  display list? Pure — Windows never. */
export function captureTargetSupported(
  platform: string | null | undefined,
  agentVersion: string | null | undefined,
): boolean {
  if (platform === 'windows') return false;
  return versionAtLeast(agentVersion, CAPTURE_TARGET_DISPATCH_MIN_AGENT_VERSION.split('.').map((n) => parseInt(n, 10) || 0));
}

/** AGT-6: may a session on this device use macOS accessibility elements?
 *  Pure — Windows never (its labelled list comes from uia_tree, not frames). */
export function axElementsSupported(
  platform: string | null | undefined,
  agentVersion: string | null | undefined,
): boolean {
  if (platform === 'windows') return false;
  return versionAtLeast(agentVersion, AX_ACTION_DISPATCH_MIN_AGENT_VERSION.split('.').map((n) => parseInt(n, 10) || 0));
}

export function versionAtLeast(version: string | null | undefined, min: number[]): boolean {
  if (!version) return false;
  const parts = String(version).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < min.length; i++) {
    const a = parts[i] ?? 0;
    if (a > min[i]) return true;
    if (a < min[i]) return false;
  }
  return true; // equal
}

export interface AgentLike {
  agentVersion?: string | null;
  lastSeenAt?: Date | null;
  platform?: string | null;
  capabilities?: readonly string[] | null;
}

/** True when the paired Mac can run computer_* commands right now.
 *  W0: an advertising agent answers from its advertisement (a Windows agent
 *  ships computer_* but not iMessage); a legacy Mac row keeps the version gate. */
export function computerUseAvailable(agent: AgentLike | null | undefined): boolean {
  if (!agent || !isOnline(agent.lastSeenAt)) return false;
  if (advertisesCapabilities(agent)) return hasCapability(agent, 'computer');
  return versionAtLeast(agent.agentVersion, MIN_COMPUTER_VERSION);
}

function lastSeenAgo(lastSeenAt: Date | null | undefined): string {
  if (!lastSeenAt) return 'never seen online';
  const mins = Math.max(0, Math.round((Date.now() - new Date(lastSeenAt).getTime()) / 60000));
  if (mins < 1) return 'last seen just now';
  if (mins < 60) return `last seen ${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `last seen ${hours} h ago`;
  return `last seen ${Math.round(hours / 24)} d ago`;
}

/** Platform hint for the "nothing paired" status copy (ticket c416dbb5): an
 *  allowed-folder style or a device row can say which desktop OS the user is
 *  on even when no agent is paired. Unknown ⇒ neutral copy naming BOTH the
 *  Mac and Windows apps — a Windows user must never be told to pair "the Mac app". */
export type DesktopPlatformHint = 'macos' | 'windows' | null | undefined;

/** The ONE "no desktop agent is paired" line, shared by computer use and the
 *  local browser so both name the actual next step on the right OS. */
export function noPairedAgentStatus(platformHint: DesktopPlatformHint, purpose: string): string {
  if (platformHint === 'windows') {
    return `not connected — no Digby Windows agent is paired (open the Digby app on this PC → Account → Integrations → Connect your PC → "Set up the Digby agent on this PC" to ${purpose})`;
  }
  if (platformHint === 'macos') {
    return `not connected — no Digby Mac agent is paired (pair the Mac app to ${purpose})`;
  }
  return `not connected — no Digby desktop agent is paired (open the Digby app on your Mac or Windows PC → Account → Integrations → Connect your Mac / Connect your PC to ${purpose})`;
}

/** Human-readable computer-use availability for the paired Mac.
 *  W0: Windows rows get Windows-app copy; legacy/advertised Mac rows keep the
 *  exact historical strings (pinned by tests and surfaced in the product). */
export function computerAgentStatus(agent: AgentLike | null | undefined, platformHint?: DesktopPlatformHint): string {
  if (!agent) {
    return noPairedAgentStatus(platformHint, 'let Digby see and drive your computer');
  }
  const isWindows = platformNoun(agent) === 'Windows PC';
  if (!isOnline(agent.lastSeenAt)) {
    return isWindows
      ? `offline — your paired Windows PC is ${lastSeenAgo(agent.lastSeenAt)} (open the Digby app to reconnect)`
      : `offline — your paired Mac is ${lastSeenAgo(agent.lastSeenAt)} (open the Digby Mac app to reconnect)`;
  }
  if (advertisesCapabilities(agent)) {
    if (hasCapability(agent, 'computer')) {
      return `connected (${isWindows ? 'Windows agent' : 'Mac app'} v${agent.agentVersion || 'unknown'})`;
    }
    return `connected — this ${isWindows ? 'Windows PC' : 'Mac'} does not support computer use`;
  }
  if (!versionAtLeast(agent.agentVersion, MIN_COMPUTER_VERSION)) {
    return `connected but too old — Mac app v${agent.agentVersion || 'unknown'}; computer use needs v${MIN_COMPUTER_VERSION.join('.')} or newer (update the Digby Mac app)`;
  }
  return `connected (Mac app v${agent.agentVersion || 'unknown'})`;
}
