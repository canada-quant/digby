/**
 * Agent platform + capability advertisement (W0, 2026-09-25).
 *
 * The backend now stores a per-agent platform + capability set (Prisma
 * IMessageAgent.platform / .capabilities — migration 20260925031500). The
 * Windows agent advertises `platform: 'windows'` and `capabilities:
 * ['browser','computer']` at pair time and on every poll, so the backend's
 * gates (computerUseAvailable / localBrowserAvailable) answer from the
 * advertisement instead of guessing from Mac version numbers (roadmap §2.7).
 *
 * AGENT_VERSION 0.9.1 (ticket 4424ebd6, 2026-10-21): the helper locator fix
 * — the shipped bundle installs digby-win-helper.exe at the BUNDLE ROOT
 * (beside dist/, per digby.nsi SecAgent) but 0.9.0 probed only INSIDE dist/
 * (join(__dirname,…)), so a fresh standard install paired + polled fine but
 * every computer_* command failed with "helper executable not found".
 * 0.9.1 probes the bundle root FIRST, then inside dist/ (legacy manual
 * workaround). No wire/capability change: 0.9.1 sits above every backend
 * dispatch gate exactly like 0.9.0 — in particular the 0.9.0 minAgentVersion
 * UIA gate (Mac 0.5.x can never claim uia_*; this agent still can).
 * Base 0.9.0 (W3 — UIA perception): the Rust helper (digby-win-helper)
 * replaces the W1 native-FFI layer — Windows Graphics Capture (GDI
 * fallback), SendInput, UI Automation tree dumps + pattern invoke, and the
 * safety surfaces (elevation/secure-desktop/DRM/anti-cheat, frozen UIA_*
 * refusal codes). Capabilities unchanged ['browser','computer'] —
 * uia_tree/uia_invoke ride the existing 'computer' capability.
 *
 * AGENT_VERSION 0.9.2 (ticket 8f173260): `computer_paste` — set the Windows
 * clipboard to a string and send Ctrl+V, so a LONG payload (a 1500-char JS
 * one-liner in a DevTools console) arrives VERBATIM in one action instead of
 * being re-typed (which corrupted a character and silently no-op'd), and
 * without tripping the console's autocomplete popup. The backend offers the
 * paste tool only to agents this new (PASTE_DISPATCH_MIN_AGENT_VERSION) — no
 * wire/capability change, it rides 'computer' like the UIA pair.
 *
 * AGENT_VERSION 0.9.3 (ticket 5a18e525): inbound-free browser launch — the
 * Digby profile's chrome-headless-shell now launches with args that stop the
 * WebRTC mDNS responder (UDP 224.0.0.251:5353) and ICE sockets from binding,
 * the binds that made Windows Defender Firewall raise its blocking prompt on
 * the owner's desktop. No wire/capability change (browser commands ride
 * 'browser' as before); a device on 0.9.3 has the fix, 0.9.2 does not.
 *
 * AGENT_VERSION 0.9.5 (ticket d81d129b): THE TUNNEL PRODUCER — `remote-ready`
 * was structurally unreachable (no agent could ever emit the `tunnel` token:
 * enable saved a hard-coded tunnelOnly:false and the poll copied it into the
 * advert). The binding is now PROBED LIVE on every poll: this PC must hold an
 * IPv4 address inside the tunnel CIDR AND the Defender rule scoping 3389 to
 * that CIDR must be enforced before `tunnel` is advertised;
 * `remote-access status` names the actual cause when it is not, and enable
 * prints what the fleet will really show. No wire/capability change.
 *
 * AGENT_VERSION 0.9.4 (ticket 564d0494): the unattended 'credguard' gate had
 * Microsoft's Win32_DeviceGuard service enum inverted — it keyed on
 * SecurityServicesRunning value 2 (HVCI / memory integrity, the Windows 11
 * default on eligible hardware) instead of value 1 (Credential Guard), so
 * `unattended enable` refused on every memory-integrity box and told the
 * owner to turn a feature off that was not running. 0.9.4 keys the gate on
 * service 1. No wire/capability change; a device on 0.9.4 has the fix, 0.9.3
 * does not.
 *
 * AGENT_VERSION 0.9.5 (ticket 55fbb889): readiness ATTESTED, not inferred —
 * the remote-access advert's `tunnel` mark and the `no-tunnel` blocker derive
 * from the MEASURED netsh scoping (rule scoped to the tunnel CIDR + every
 * firewall profile on), never the config `tunnelOnly` echo (written false by
 * enable, never true — remote-ready was unreachable for every
 * correctly-enabled device). `tunnelBound` in `remote-access status` output
 * is the same measured fact, so the CLI and the fleet badge agree.
 */

export const AGENT_VERSION = '0.9.5';

export const PLATFORM = 'windows' as const;

/** What this build ships. iMessage is macOS-only — never advertised here. */
export const CAPABILITIES = ['browser', 'computer'] as const;

/** Pair-body advert (POST /digby/imessage/pair/complete). */
export function pairAdvertisement() {
  return {
    platform: PLATFORM,
    capabilities: [...CAPABILITIES],
  };
}

/** Poll-query advert (GET /digby/imessage/agent/poll?...). */
export function pollAdvertisementQuery(): string {
  return `version=${encodeURIComponent(AGENT_VERSION)}&platform=${PLATFORM}&capabilities=${CAPABILITIES.join(',')}`;
}
