/**
 * BROKERED REMOTE ACCESS — macOS device side (ticket c468f922, OWNER RULING
 * 2026-10-29 on card oq_b5118c38: "can we do option three but a little more
 * secure like how it's just like TeamViewer").
 *
 * WHAT THIS DOES. Option 3 = drive the OS's OWN remote channel instead of the
 * framebuffer. On macOS that channel is Screen Sharing / ARD: `screensharingd`,
 * installed and configured by ARDAgent's `kickstart` tool, listening on RFB
 * 5900 — and, critically, able to authenticate **at the login window**, which
 * is the whole reason it is worth having. This module probes that channel,
 * plans a HARDENED enable, plans a REVERT, and never stores the account
 * password.
 *
 * THREE THINGS THAT MAKE THIS "MORE SECURE" THAN PLAIN OPTION 3 — each is a
 * verified platform fact, not a preference:
 *
 * 1. NO ACCOUNT PASSWORD. The shipped unattended PRESET needs the account
 *    password (`/etc/kcpassword`) because auto-login runs before any session
 *    exists. This channel does NOT: Screen Sharing takes its own VNC password
 *    (`kickstart -configure -clientopts -setvncpw -vncpw …` with
 *    `-setvnclegacy -vnclegacy yes`). Using the account password here would be
 *    strictly worse than the preset — an inbound service accepting the real
 *    login password is a remotely-usable credential that also unlocks every
 *    other power of that account.
 *
 * 2. IT DOES NOT TRUST BINDING, BECAUSE macOS CANNOT BIND. `kickstart` has NO
 *    interface-restriction flag. Its `-targetdisk` option is a MOUNTPOINT for
 *    operating on another boot volume (verified against the authoritative flag
 *    reference, ss64.com/mac/kickstart.html) and is NOT an interface control —
 *    mistaking it for one is exactly how a device ends up with a public VNC
 *    port. So "never publicly exposed" is enforced by a PF anchor rule
 *    (`planFirewallRule`) that passes the port ONLY on the tunnel interface and
 *    drops it everywhere else, and the verdict treats a missing firewall rule
 *    as a blocker rather than a nicety.
 *
 * 3. NO "ALL USERS, ALL PRIVILEGES". `kickstart -configure -allowAccessFor
 *    -allUsers -privs -all` is what most recipes online paste, and ss64
 *    explicitly warns it "can be used to grant very permissive incoming access
 *    permissions". The plan here uses `-allowAccessFor -specifiedUsers` and
 *    lists only the designated brokered account.
 *
 * ⚠ THE ONE LEAK THIS DESIGN CANNOT CLOSE, STATED PLAINLY. `kickstart` accepts
 * the VNC password ONLY as an argv argument — it reads no stdin, no file, no
 * env var. For the seconds the command runs, any local user can see it in
 * `ps`. That is why the credential MUST be dedicated (a stolen VNC password
 * grants VNC-through-the-firewall, not the account), why the enable runs
 * immediately rather than being queued, and why this module NEVER logs argv
 * (`argvContainsSecret` regressions are pinned by test). Do not describe the
 * VNC password as "secret at rest" — it is passed in the clear to a process.
 *
 * WHAT THIS MODULE DELIBERATELY DOES NOT DO: it ships no RFB/VNC client and
 * does not make `computer_task` type at a login window. It provisions and
 * governs the channel; the operator/broker path that drives it is separate.
 * That distinction is why the fleet's `prelogin_input` fact stays honest.
 *
 * Pure planning + parsing (the exec seam is injected, exactly like
 * `unattended.ts`), so every decision here is unit-tested without a Mac.
 */

import { execFile } from 'child_process';
import { uptime as osUptime } from 'os';

// ── IO seam (injected so tests never touch a real Mac) ───────────────────────
export interface MacRemoteRunResult { stdout: string; code: number; stderr?: string }
export interface MacRemoteIo {
  /** Run a command; never throws — a failure is `{stdout:'', code≠0}`.
   *
   *  `stderr` exists for ONE distinction (ticket e530220e): macOS prints
   *  "The domain/default pair … does not exist" on STDERR, and that sentence is
   *  the only way to tell "this key was never set" (a POSITIVE fact — see
   *  parseAllowScreenSharing) apart from "the read failed". Before it, both
   *  arrived as `{stdout:'', code:1}` and the honest-unknown rule turned a
   *  stock Mac's default-off Screen Sharing into `unavailable`, which the card
   *  rendered as "the agent is too old to report a remote channel". */
  run(cmd: string, args: string[], opts?: { stdin?: string }): Promise<MacRemoteRunResult>;
  /** True when a path exists (fire-and-forget stat; never throws). */
  exists(path: string): Promise<boolean>;
}

/** The executable that owns the macOS channel. Absolute: ARDAgent's Resources
 *  dir is not on PATH, and a PATH lookup would let an earlier dir shadow it. */
export const KICKSTART =
  '/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart';

/** Where macOS keeps the Screen Sharing authorization flags. */
export const REMOTE_MANAGEMENT_PLIST = '/Library/Preferences/com.apple.RemoteManagement';

/** The VNC password file macOS writes when legacy VNC auth is configured. Its
 *  PRESENCE is probeable; its CONTENT is deliberately never read. */
export const VNC_SETTINGS_FILE = '/Library/Preferences/com.apple.VNCSettings.txt';

/**
 * The ENFORCEMENT preamble the enable plan runs before it writes any rule.
 *
 * WHY THIS EXISTS (defect found 2026-10-29 by live measurement). `pfctl -a NAME
 * -f -` loads rules into a named anchor and they read back perfectly — while
 * filtering NOTHING, because:
 *   • stock macOS ships pf DISABLED, and
 *   • stock `/etc/pf.conf` references only `com.apple/*`, so a named anchor that
 *     nothing points at is never evaluated.
 * Before this preamble existed, `remote-access enable` could report success and
 * the probe could report `scoped=true` with port 5900 completely unfiltered.
 *
 * WHAT IT DOES, in order, and why each part is safe:
 *   1. Appends ONE `anchor "com.digby.brokered"` line to /etc/pf.conf — purely
 *      additive, idempotent (grep-guarded), with a one-time .digby.bak copy. It
 *      never rewrites or removes an existing line, so the stock com.apple/* rules
 *      are untouched.
 *   2. Reloads the main ruleset so the reference takes effect.
 *   3. Enables pf if it is off (`pfctl -e`; "already enabled" is tolerated).
 *   4. VERIFIES both conditions and exits non-zero if either is unmet — so the
 *      caller's fail-closed path reverts instead of leaving a half-open device.
 *
 * The anchor reference persisting in /etc/pf.conf is what makes this survive a
 * reboot; `planMacRemoteRevert` removes the anchor's RULES, and an empty anchor
 * filters nothing, so the leftover reference is inert after a revoke.
 */
export const PLAN_PF_ENFORCEMENT_SCRIPT = [
  'set -e',
  'CONF=/etc/pf.conf',
  'ANCHOR=com.digby.brokered',
  'if ! grep -q "anchor \\"$ANCHOR\\"" "$CONF" 2>/dev/null; then',
  '  cp -n "$CONF" "$CONF.digby.bak" 2>/dev/null || true',
  '  printf \'\\nanchor "%s"\\n\' "$ANCHOR" >> "$CONF"',
  'fi',
  'pfctl -f "$CONF" >/dev/null 2>&1 || pfctl -f "$CONF"',
  'pfctl -e >/dev/null 2>&1 || true',
  'pfctl -s info | grep -q "Status: Enabled"',
  'pfctl -sr | grep -q "anchor \\"$ANCHOR\\""',
].join('\n');

/** REALRUN runner. Same discipline as `unattended.ts`'s realMacIo: execFile (no
 *  shell, so no quoting surprises). NOTE — `maxBuffer` and `timeout` are the
 *  only knobs; there is no argv logging here or anywhere in this module. */
export const realMacRemoteIo: MacRemoteIo = {
  run(cmd, args, opts) {
    return new Promise((resolve) => {
      const child = execFile(cmd, args, { timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        // stderr is captured (not logged) purely so parseAllowScreenSharing can
        // tell macOS's "does not exist" — a POSITIVE "never set" — from a read
        // that genuinely failed (ticket e530220e).
        resolve({ stdout: String(stdout || ''), code: err ? 1 : 0, stderr: String(stderr || '') });
      });
      if (opts?.stdin) {
        try { child.stdin?.end(opts.stdin); } catch { /* the command may not read stdin */ }
      }
    });
  },
  exists(path) {
    return new Promise((resolve) => {
      execFile('test', ['-e', path], (err) => resolve(!err));
    });
  },
};

// ── Parsers (pure; one per probe line) ──────────────────────────────────────

/** `defaults read …Remotemanagement ALLOW_SCREENSHARING` → 1 ⇒ enabled.
 *  Absent key ⇒ false (POSITIVELY not enabled); a failed read ⇒ null (unknown).
 *
 *  TWO REAL OUTPUT SHAPES, both handled: reading a SPECIFIC key prints the bare
 *  value ("1" / "0"), while the whole-domain form prints `ALLOW_SCREENSHARING =
 *  1`. A bare value that this missed would silently read as UNKNOWN — which
 *  would hide a DISABLED screen-sharing behind "unknown" and, worse, hide an
 *  ENABLED one that lost its firewall scope (the exposure case).
 *
 *  TICKET e530220e — WHY "DOES NOT EXIST" IS `false` AND NOT `null`. A stock
 *  Mac has never enabled Screen Sharing, so the key is simply absent and macOS
 *  answers `The domain/default pair … does not exist`. This used to resolve
 *  `null`, and `null` upstream means "the agent could not tell", so the agent
 *  emitted NO `remoteaccess` param at all on EVERY poll — and the backend's
 *  absent-never-clobbers rule then reported `unavailable`, which the card
 *  renders as "the agent on this Mac is too old to report a remote channel —
 *  update it". That sentence is false on a current build and it is exactly what
 *  the owner reported. The `off` state was added to
 *  remote-access-verdict.ts for this precise case ("honest off read as too old
 *  to report") but the agent never emitted it, because an absent key never
 *  reached that branch.
 *
 *  The distinction that keeps this honest: macOS SAYING the pair does not exist
 *  is a measurement — the ARD `ALLOW_SCREENSHARING` enable flag is not set. That
 *  fact is SCOPED to ARD: it says nothing about a third-party VNC server binding
 *  port 5900 itself, so `off` here must never be read as "nothing can reach this
 *  Mac's screen". A read that fails for any OTHER reason (permissions, a missing
 *  plist domain we cannot interpret) stays `null`, so an unreadable device is
 *  never silently reported as healthy-off.
 *  `stderr` carries that sentence: `defaults` prints diagnostics there, not on
 *  stdout.
 */
export function parseAllowScreenSharing(stdout: string, code = 0, stderr = ''): boolean | null {
  const s = String(stdout ?? '').trim();
  // Bare-value form (`defaults read <plist> <key>`).
  const bare = /^([01])$/.exec(s);
  if (bare) return bare[1] === '1';
  const m = /ALLOW_SCREENSHARING\s*=\s*(\d+)/i.exec(s);
  if (m) return m[1] === '1';
  // The key was never set — macOS says so on stderr. That is a POSITIVE
  // "not enabled", not an unknown (ticket e530220e).
  if (/does not exist/i.test(`${s}\n${String(stderr ?? '')}`)) return false;
  // Anything else: an honest unknown, never a fabricated false.
  if (code !== 0) return null;
  return null;
}

/** `socketfilterfw --getglobalstate` → true only for an explicitly ENABLED
 *  firewall. Any other wording is unknown (null), because "not enabled" and
 *  "could not read" lead to different advice. */
export function parseSocketfilterState(stdout: string): boolean | null {
  const s = stdout.toLowerCase();
  if (/firewall is enabled/.test(s)) return true;
  if (/firewall is disabled/.test(s)) return false;
  return null;
}

/**
 * `pfctl -s info` → is pf actually FILTERING?
 *
 * WHY THIS EXISTS (defect found 2026-10-29 by live measurement, not review).
 * Writing rules into a named anchor with `pfctl -a NAME -f -` is NOT the same
 * as them being enforced. Two independent conditions must hold, and NEITHER
 * was checked before this fix:
 *
 *   1. pf itself must be enabled. Stock macOS ships pf **disabled**, so an
 *      anchor can load and read back perfectly while every packet passes.
 *   2. The anchor must be REFERENCED from the main ruleset. Stock
 *      `/etc/pf.conf` references only `com.apple/*`; a named anchor that no
 *      `anchor "NAME"` rule points at is never evaluated.
 *
 * Without both, `pfctl -a com.digby.brokered -sr` still prints our `pass` and
 * `block` lines — so the old probe read them back, called it
 * `firewallScopedToTunnel: true` and the fleet reported the channel as
 * HARDENED while port 5900 was wide open. That is a false green on the one
 * boundary the whole feature rests on, which is strictly worse than a false
 * red: a false red gets investigated, a false green gets trusted.
 */
export function parsePfEnabled(stdout: string): boolean | null {
  const s = String(stdout ?? '');
  if (/Status:\s*Enabled/i.test(s)) return true;
  if (/Status:\s*Disabled/i.test(s)) return false;
  return null;
}

/**
 * `pfctl -sr` (the MAIN ruleset, no `-a`) → does it reference our anchor?
 * A rule of the form `anchor "com.digby.brokered" all` is what makes the
 * anchor's contents live. Absent ⇒ the anchor is inert.
 */
export function parseAnchorReferenced(stdout: string, anchorName: string): boolean | null {
  const s = String(stdout ?? '');
  if (!s.trim()) return null;
  // 55fbb889 (council hole 4): a COMMENTED line is not a reference — the raw
  // /etc/pf.conf read must never mistake `# anchor "com.digby.brokered"` for
  // a live one. pfctl -sr output carries no comments, so this guard is inert
  // there and load-bearing for the file read. A non-empty file whose live
  // lines mention no anchor is a DEFINITE false (the reference is absent),
  // never an unknown.
  const liveLines = s
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (liveLines.length === 0) return false;
  const escaped = anchorName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`anchor\\s+"${escaped}"`, 'i').test(liveLines.join('\n'));
}

/** `pfctl -a com.digby.brokered -sr` → which ports our anchor passes.
 *  Returns the set of ports mentioned in PASS rules; a `block` line for the
 *  same port is what makes the anchor meaningful. */
export function parsePfAnchor(stdout: string): { passPorts: number[]; blockPorts: number[]; passOnInterfaces: string[] } {
  const passPorts: number[] = [];
  const blockPorts: number[] = [];
  const passOnInterfaces: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const iface = /\bon\s+(\w+)/.exec(line)?.[1];
    const port = /\bport\s+(\d+)/.exec(line)?.[1];
    if (/^pass\b/i.test(line)) {
      if (port) passPorts.push(Number(port));
      if (iface) passOnInterfaces.push(iface);
    } else if (/^block\b/i.test(line)) {
      if (port) blockPorts.push(Number(port));
    }
  }
  return { passPorts, blockPorts, passOnInterfaces };
}

// ── VNC port live-state (ticket 5945f239) ────────────────────────────────────
/** The port the brokered channel serves RFB on (the PF anchor's port). */
export const VNC_PORT = 5900;

/**
 * `netstat -an -p tcp` → the channel's LIVE port state.
 *
 * WHY THIS EXISTS (ticket 5945f239, mishap 2026-11-25 18:09Z): `remote-access
 * enable` judged success by exit codes and a PF read-back, never by whether
 * screensharingd is actually LISTENING on 5900. On the owner's machine the
 * enable dropped their live Screen Sharing session and left every reconnect
 * refused — the exact state a `netstat` LISTEN check would have caught as
 * "not accepting" seconds after the restart, in time to roll back.
 *
 * `listening`: true when a socket is bound to *.5900 in LISTEN (the service
 * accepts connections), false when netstat answered with no such line (the
 * service is NOT accepting — the refusing state), null when the read failed
 * (unknown, never counted as healthy). `established`: live inbound sessions
 * (local endpoint port 5900, state ESTABLISHED) — the pre-enable warning and
 * the mishap's "session dropped" shape both key off this number.
 */
export function parseVncPortState(stdout: string, code = 0): { listening: boolean | null; established: number } {
  const s = String(stdout ?? '');
  if (code !== 0 || !s.trim()) return { listening: code === 0 ? false : null, established: 0 };
  let listening = false;
  let established = 0;
  for (const rawLine of s.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^Proto\b/i.test(line)) continue;
    const cols = line.split(/\s+/);
    const state = cols[cols.length - 1]?.toUpperCase();
    const local = cols[3] ?? '';
    // The local endpoint's service port is the suffix after the last dot
    // (macOS renders `*.5900` / `192.168.1.12.5900`).
    const localPort = local.split('.').pop();
    if (localPort !== String(VNC_PORT)) continue;
    if (state === 'LISTEN') listening = true;
    else if (state === 'ESTABLISHED') established += 1;
  }
  return { listening, established };
}

// ── Tunnel-interface facts (ticket b9e45021) ────────────────────────────────
// The old enable CLI defaulted a missing [tunnelInterface] argument to the
// literal string "utun" — which is NOT an interface name (macOS tunnels are
// utun0, utun3, utunN), so the PF rule it wrote matched no traffic at all and
// port 5900 was dropped on every real path, including the tunnel the channel
// exists to serve. These helpers read the LIVE interface table instead.

/** `ifconfig -l` → the full interface-name token list (null when the read
 *  failed). Used to validate an EXPLICIT tunnelInterface the operator typed
 *  (existence = membership) and to seed the auto-detect pass. */
export function parseInterfaceList(stdout: string, code = 0): string[] | null {
  if (code !== 0) return null;
  const s = String(stdout ?? '').trim();
  if (!s) return null;
  return s.split(/\s+/).filter(Boolean);
}

/** `ifconfig <iface>` → its unicast addresses, link-local EXCLUDED.
 *
 * WHY link-local is excluded: every utun carries an fe80::/64 the moment it
 * exists, so "has any address" would name every tunnel interface on the
 * machine — including dead ones routing nothing. Only a routed address says
 * a real tunnel lives on that interface. */
export function parseIfconfigAddresses(stdout: string): { inet: string[]; inet6: string[] } {
  const inet: string[] = [];
  const inet6: string[] = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    // `inet 100.64.1.9 --> 100.64.1.9 netmask 0xffffffc0` (a CGNAT doc-value
  // address the export scrub gate allow-lists)
    const v4 = /^inet\s+(\d+\.\d+\.\d+\.\d+)/.exec(line);
    if (v4) inet.push(v4[1]);
    // `inet6 fd7a:115c:a1e0:1::2 prefixlen 128` — skip fe80:: (link-local).
    const v6 = /^inet6\s+([0-9a-f:]+)/i.exec(line);
    if (v6 && !v6[1].toLowerCase().startsWith('fe80:')) inet6.push(v6[1].toLowerCase());
  }
  return { inet, inet6 };
}

/** True for addresses in the tailnet's DOCUMENTED ranges (Tailscale CGNAT
 *  100.64.0.0/10 IPv4 + fd7a:115c:a1e0::/48 IPv6 ULA — public constants, not
 *  secrets). The PF rule exists to scope 5900 to the tailnet, so the
 *  interface carrying a tailnet address is the one the brokered path rides. */
export function isTailnetAddress(addr: string): boolean {
  const a = String(addr ?? '').toLowerCase();
  const v4 = /^(\d+)\.(\d+)\./.exec(a);
  if (v4) return Number(v4[1]) === 100 && Number(v4[2]) >= 64 && Number(v4[2]) <= 127;
  return a.startsWith('fd7a:115c:a1e0:');
}

export interface TunnelInterfaceCandidate {
  name: string;
  /** Unicast (non-link-local) addresses observed on the interface. */
  addresses: string[];
}

/** The AUTO-DETECT decision: pick an interface ONLY when exactly one utun
 *  carries a tailnet-range address. Any other outcome — two tailnet
 *  candidates, none, or only non-tailnet tunnels — yields null and the CLI
 *  must REQUIRE the argument. A missing argument selects a security
 *  boundary, so ambiguity refuses rather than guesses. */
export function pickTunnelInterface(candidates: TunnelInterfaceCandidate[]): {
  picked: string | null;
  tailnet: string[];
  addressed: string[];
} {
  const tailnet = candidates.filter((c) => c.addresses.some((a) => isTailnetAddress(a))).map((c) => c.name);
  const addressed = candidates.filter((c) => c.addresses.length > 0).map((c) => c.name);
  return { picked: tailnet.length === 1 ? tailnet[0] : null, tailnet, addressed };
}

/** Read the live utun table (read-only, never throws — a failed read reports
 *  no candidates so the CLI refuses rather than guesses). */
export async function detectTunnelInterfaces(io: MacRemoteIo): Promise<TunnelInterfaceCandidate[]> {
  const list = await io.run('ifconfig', ['-l']);
  const names = parseInterfaceList(list.stdout, list.code);
  if (!names) return [];
  const out: TunnelInterfaceCandidate[] = [];
  for (const name of names.filter((n) => /^utun\d+$/.test(n))) {
    const details = await io.run('ifconfig', [name]);
    if (details.code !== 0) continue; // vanished between the two reads — skip
    const { inet, inet6 } = parseIfconfigAddresses(details.stdout);
    out.push({ name, addresses: [...inet, ...inet6] });
  }
  return out;
}

/**
 * Every fact the macOS channel reports, each degrading to null/unknown
 * independently — one unreadable key never blinds the detector, and never
 * fabricates a blocker.
 */
export interface MacRemoteSnapshot {
  /** ALLOW_SCREENSHARING (null = unreadable). */
  screenSharingEnabled: boolean | null;
  /** The VNC password file exists ⇒ a dedicated channel credential is set.
   *  null = could not tell. */
  vncCredentialPresent: boolean | null;
  /** The application firewall is enabled (null = unknown). INFORMATIONAL ONLY
   *  since 55fbb889: the app firewall never gates port 5900 (screensharingd is
   *  an Apple system service it auto-permits), so it is no longer a blocker —
   *  the PF anchor is the exposure boundary. Kept because the CLI prints it. */
  firewallEnabled: boolean | null;
  /** The anchor passes 5900 on the tunnel and drops it elsewhere AND is
   *  actually ENFORCED (pf enabled + anchor referenced). A rule that merely
   *  reads back correctly is not scoping anything — see parsePfEnabled.
   *  Readable ONLY by root: the unprivileged daemon gets null here (which is
   *  the honest answer, never a fabricated blocker). */
  firewallScopedToTunnel: boolean | null;
  /** pf packet filtering is ON (`pfctl -s info`). Stock macOS ships it OFF. */
  pfEnabled: boolean | null;
  /** The main ruleset references our anchor. An unreferenced anchor is inert. */
  anchorReferenced: boolean | null;
  /** The device is bound to the brokered tunnel, PROVED LIVE on every probe
   *  (d81d129b): the recorded tunnel interface read back with a unicast
   *  address in the tailnet ranges (100.64.0.0/10 / fd7a:115c:a1e0::/48 —
   *  the network the brokered sessions ride). The old build copied a
   *  hard-coded `false` here ("a local probe cannot prove an outbound
   *  binding"), which made `remote-ready` structurally unreachable: no code
   *  path on any agent could ever advertise `tunnel`. The property the fleet
   *  actually needs is locally provable — see `tunnelAdvertProven`. */
  tunnelBound: boolean;
  /** The tunnel interface name used in the PF rule. */
  tunnelInterface: string;
}

/** The closed blocker vocabulary this module emits — mirrors the backend leaf
 *  `remote-access-verdict.ts` REMOTE_BLOCKER_PRIORITY tokens. A token the
 *  backend does not know is dropped there, so adding one here is safe but a
 *  MISSPELLING would silently vanish: the agent test pins the two lists equal. */
export type MacRemoteBlocker =
  | 'exposed'
  | 'account-password'
  | 'no-firewall'
  | 'no-cred'
  | 'no-tunnel'
  | 'scoping-stale'
  | 'stale';

/** Read the whole snapshot. Nothing here writes or mutates. */
export async function probeMacRemoteAccess(
  io: MacRemoteIo,
  opts: { tunnelInterface?: string },
): Promise<MacRemoteSnapshot> {
  // b9e45021: NO 'utun' fallback. An unset interface reads as "nothing proves
  // the rules are scoped" (scoped=false — the honest blocker when the channel
  // is enabled), never as a match against the literal "utun" the old default
  // wrote: that string is not an interface, so a rule carrying it matched no
  // traffic and false-greened the fleet advert.
  const iface = opts.tunnelInterface ?? '';
  const [sharing, vncFile, fw, anchor, pfInfo, mainRules, ifaceInfo] = await Promise.all([
    io.run('defaults', ['read', REMOTE_MANAGEMENT_PLIST, 'ALLOW_SCREENSHARING']),
    io.exists(VNC_SETTINGS_FILE),
    io.run('/usr/libexec/ApplicationFirewall/socketfilterfw', ['--getglobalstate']),
    io.run('pfctl', ['-a', 'com.digby.brokered', '-sr']),
    io.run('pfctl', ['-s', 'info']),
    io.run('pfctl', ['-sr']),
    // d81d129b — the `tunnel` token's PRODUCER. The recorded interface is read
    // back live so the binding tracks the real tunnel, not a saved flag: a
    // tunnel that goes down loses its address and the device flips to
    // not-ready on the next poll (never a stale green). Unset interface or a
    // failed read resolves NOT bound — fail closed, never a fabricated `false`
    // accusation, because not-bound only withholds the `tunnel` token.
    iface
      ? io.run('ifconfig', [iface])
      : Promise.resolve({ stdout: '', code: 1 } as MacRemoteRunResult),
  ]);
  const pf = parsePfAnchor(anchor.code === 0 ? anchor.stdout : '');
  let rulesPresent =
    pf.passPorts.includes(5900) && pf.blockPorts.includes(5900) && pf.passOnInterfaces.includes(iface);
  // b9e45021 — a rule bound to an interface that does not EXIST is not a rule
  // at all: it matches no traffic, so nothing actually scopes 5900. Only judge
  // this when the interface table READ — an unreadable table leaves the pure
  // rule-text verdict standing (never fabricating absence).
  if (rulesPresent) {
    const ifaces = await io.run('ifconfig', ['-l']);
    const list = parseInterfaceList(ifaces.stdout, ifaces.code);
    if (list && !list.includes(iface)) rulesPresent = false;
  }
  const pfEnabled = parsePfEnabled(pfInfo.code === 0 ? pfInfo.stdout : '');
  const anchorReferenced = parseAnchorReferenced(mainRules.code === 0 ? mainRules.stdout : '', 'com.digby.brokered');
  // ENFORCEMENT IS PART OF SCOPING. Rules that read back correctly but sit in
  // an unreferenced anchor with pf disabled are scoping NOTHING. Only claim
  // `true` when all three hold; `false` when the rules are wrong (a definite
  // exposure); `null` when we genuinely cannot tell.
  const scoped = !rulesPresent
    ? anchor.code === 0
      ? false
      : null
    : pfEnabled === false || anchorReferenced === false
      ? false
      : pfEnabled === true && anchorReferenced === true
        ? true
        : null;
  // d81d129b — derive the binding from the LIVE interface read (see the
  // Promise.all note). `parseIfconfigAddresses` excludes link-local, so a
  // dead tunnel (only fe80:: left) reads as NOT bound.
  const ifaceAddrs =
    ifaceInfo.code === 0 ? parseIfconfigAddresses(ifaceInfo.stdout) : { inet: [] as string[], inet6: [] as string[] };
  const tunnelBound =
    iface !== '' &&
    ifaceInfo.code === 0 &&
    // d81d129b review MINOR-2: interface KIND is part of the proof, not just
    // the address — a recorded `en0` that happens to carry a CGNAT-range
    // address (a misconfigured LAN, not a brokered tunnel) must not mint the
    // token. Tailscale on macOS always binds a utun; anything else reads NOT
    // bound (fail closed, same as a dead tunnel).
    /^utun\d+$/.test(iface) &&
    [...ifaceAddrs.inet, ...ifaceAddrs.inet6].some(isTailnetAddress);
  return {
    screenSharingEnabled: parseAllowScreenSharing(sharing.stdout, sharing.code, sharing.stderr),
    // `exists` is a boolean, never "unknown" — a probe that could not stat
    // resolves false, which is the SAFE direction here: an unreadable
    // credential file reads as missing (a blocker), never as provisioned.
    vncCredentialPresent: vncFile,
    firewallEnabled: parseSocketfilterState(fw.code === 0 ? fw.stdout : ''),
    firewallScopedToTunnel: scoped,
    pfEnabled,
    anchorReferenced,
    tunnelBound,
    tunnelInterface: iface,
  };
}

/**
 * THE SCOPING ATTESTATION COMPOSITE (ticket 55fbb889 — "attested, not
 * inferred"). `tunnel` on the wire must mean "this channel is scoped to the
 * broker tunnel", proven by measurement — never a config echo. On macOS that
 * proof lives in TWO privilege contexts, and only the composite of both is
 * honest:
 *
 *   1. ROOT can read pfctl (the anchor rules, pf enabled). The enable plan
 *      and `sudo remote-access status` measure it directly; the record of the
 *      last such verification (`remoteAccess.scoping` in agent config) is the
 *      root-attested half. Only root can CHANGE pf state or /etc/pf.conf, so
 *      a root verification stays structurally valid — bounded below by age.
 *   2. THE UNPRIVILEGED DAEMON (every poll, ~25s) can read /etc/pf.conf
 *      (world-readable) and so CONTINUOUSLY re-checks that the main ruleset
 *      still references our anchor: a reverted/rewritten pf.conf (OS update,
 *      restore-from-backup) drops the attestation immediately. It also
 *      continuously measures the user-space channel facts (screen sharing,
 *      VNC credential file) that carry `on` / `no-cred`.
 *
 * A DEFINITIVE negative (pf.conf reference gone, or a root read of
 * not-scoped) is `scoped: false` — the exposed case. Everything the composite
 * cannot prove is `null`: the advert then simply omits `tunnel` and the fleet
 * fails CLOSED. Unknown is never a blocker and never ready.
 */
export interface MacScopingEvidence {
  /** Live pfctl read — root contexts only; null when unprivileged. */
  live: boolean | null;
  /** /etc/pf.conf still references our anchor — continuously readable.
   *  false is DEFINITIVE (the anchor is inert ⇒ the port is unscoped). */
  pfConfRef: boolean | null;
  /** The root-written record of the last privileged verification
   *  (config.remoteAccess.scoping: {scoped, verifiedAt}). */
  attested: { scoped: boolean; verifiedAt: string } | null;
  /** Host boot time (ms epoch) — `os.uptime()` derived. COUNCIL HOLE 1
   *  (reboot): macOS boots with pf DISABLED and runtime-loaded anchor rules
   *  do NOT survive a reboot, while the record and the /etc/pf.conf line
   *  both do. A record predating the boot is therefore worthless: the
   *  kernel state it vouches for was wiped. Degrade to unknown (fail
   *  closed) until a root context re-attests. */
  bootTime?: number;
  /** Test seam; defaults to Date.now(). */
  now?: number;
}

/** The host's boot time in ms epoch, from the unprivileged `os.uptime()`. */
export function hostBootTimeMs(now: number = Date.now()): number {
  const uptimeSec = osUptime();
  return now - uptimeSec * 1000;
}

/** How old the root-verified scoping record may be before the daemon stops
 *  re-advertising it: after a week nobody has re-verified pf, so the composite
 *  degrades to null (fail closed) — stale, not silently trusted. The remedy
 *  the CLI prints: `sudo … remote-access status` re-verifies and re-records.
 *  M3 (adversarial review): the AGED-OUT case emits `scoping-stale` (an
 *  attestation-clock complaint with its remedy attached) so the fleet never
 *  renders it through the backend's generic "treated as exposed" accusation. */
export const SCOPING_ATTESTATION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** m3 (adversarial review): a record stamped in the FUTURE would never age
 *  out under `now - t > MAX` (negative delta) — it would be trusted forever.
 *  A future stamp past this tolerance fails closed instead. 5 minutes absorbs
 *  an NTP correction on the same host without flip-flopping the composite. */
export const SCOPING_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

/** The composite scoping verdict. Pure. `agedOut` is true only when the record
 *  exists, is positive, is corroborated, and failed ONLY the age or boot guard
 *  — the one unknown whose remedy (a root re-verify) the agent can name. */
export function macScopingComposite(ev: MacScopingEvidence): { scoped: boolean | null; agedOut?: boolean } {
  // The continuous, unprivileged file read outranks the record: a pf.conf
  // without our anchor reference makes the anchor inert NOW, whatever a past
  // root verification said. (m2, adversarial review: this ALSO outranks a
  // live root read — deliberate, fail-closed: rules still loaded in the
  // kernel while /etc/pf.conf no longer references the anchor are one pf
  // reload or reboot from vanishing, so the composite refuses to advertise
  // that state as scoped. The comment's "authoritative" below means "when it
  // is the ONLY evidence left", not "outranks a definitive file read".)
  if (ev.pfConfRef === false) return { scoped: false };
  // A root-context live read is authoritative and current.
  if (ev.live === true) return { scoped: true };
  if (ev.live === false) return { scoped: false };
  // Unprivileged daemon: the root record must be fresh, positive, still
  // corroborated by the pf.conf reference (null ref = cannot confirm), and
  // POST-DATE THE BOOT (a reboot wiped the kernel pf state the record
  // vouches for — the record surviving the reboot proves nothing about the
  // now-current kernel state; fail closed until root re-attests).
  const rec = ev.attested;
  if (!rec || rec.scoped !== true) return { scoped: null };
  const t = Date.parse(rec.verifiedAt);
  const now = ev.now ?? Date.now();
  if (!Number.isFinite(t)) return { scoped: null };
  // m3: a future-dated record is corrupt-or-clock-skewed — fail closed.
  if (t - now > SCOPING_FUTURE_TOLERANCE_MS) return { scoped: null };
  if (now - t > SCOPING_ATTESTATION_MAX_AGE_MS) return { scoped: null, agedOut: true };
  if (typeof ev.bootTime === 'number' && t < ev.bootTime) return { scoped: null, agedOut: true };
  if (ev.pfConfRef === true) return { scoped: true };
  return { scoped: null };
}

/** `/etc/pf.conf` → does the MAIN ruleset reference our anchor? Continuous
 *  and unprivileged (the file is world-readable; only root can change it).
 *  Uses the same parser as the pfctl read so the two agree on the shape. */
export async function readPfConfAnchorReference(
  io: MacRemoteIo,
  anchorName = 'com.digby.brokered',
): Promise<boolean | null> {
  const res = await io.run('cat', ['/etc/pf.conf']);
  if (res.code !== 0) return null;
  return parseAnchorReferenced(res.stdout, anchorName);
}

/**
 * The blockers this snapshot proves. NOTE the asymmetry that keeps the fleet
 * honest: an UNKNOWN never becomes a blocker (a device we cannot probe is not
 * accused of being exposed), but an unknown also never reads as ready — the
 * backend verdict requires positive `tunnel` + no blockers.
 *
 * 55fbb889 — WHAT CHANGED AND WHY. `tunnel` is now the MEASURED scoping
 * composite (macScopingComposite), never the config `tunnelOnly` echo (which
 * `enable` wrote false and no code ever set true — remote-ready was
 * unreachable for EVERY correctly-enabled device, the exact ticket report).
 * Consequences, each deliberate:
 *   - `exposed` + `no-tunnel` co-emit on a DEFINITIVE unscoped channel
 *     (composite scoped === false): the port is reachable beyond the tunnel
 *     (exposed) AND there is no tunnel binding (no-tunnel) — two facts, two
 *     tokens, one measurement.
 *   - The UNKNOWN scoping case emits NOTHING — UNLESS the record AGED OUT
 *     (over 7d, or predating the boot): that emits `scoping-stale`, an
 *     attestation-clock complaint (M3, adversarial review) so the fleet names
 *     the remedy — a root re-verify — instead of falling through to the
 *     backend's "did not advertise the tunnel binding — treated as exposed"
 *     accusation while touchAgent keeps stamping a fresh clock beside it.
 *   - The application-firewall (`no-firewall`) blocker is RETIRED: pf IS the
 *     boundary, and the app firewall auto-permits Apple's screensharingd in
 *     its default modes, so gating ready on it made every stock,
 *     correctly-enabled Mac permanently not-ready with a remedy the owner
 *     could not apply (the CLI does not enable the app firewall).
 *     `firewallEnabled` stays in the snapshot as an informational CLI print.
 *     M4 (adversarial review) — the ONE exception, recorded honestly:
 *     "Block all incoming connections" (Apple mh11783) DOES block the
 *     sharing services; under it this channel is unreachable while the
 *     composite still reads scoped, so the advert renders a green the
 *     connection cannot cash (availability-direction only, never a false
 *     exposed). The unprivileged probe cannot distinguish that mode yet —
 *     `socketfilterfw --getglobalstate` answers only enabled/disabled — so
 *     it is documented here and in UNATTENDED_DEVICES §10.4.4 rather than
 *     silently assumed away.
 */
export function evaluateMacRemoteAccess(
  snap: MacRemoteSnapshot,
  scoping: { scoped: boolean | null; agedOut?: boolean } = { scoped: null },
): { enabled: boolean; blockers: MacRemoteBlocker[] } {
  const enabled = snap.screenSharingEnabled === true;
  const blockers: MacRemoteBlocker[] = [];
  // d81d129b — the BINDING half, read from the snapshot: a recorded interface
  // with no tailnet-range address names its honest blocker even when the
  // scoping composite is unknown (single-arg callers, the status CLI, the
  // fleet replay) — a silent permanent NO was the original bug.
  if (enabled && snap.tunnelBound !== true) blockers.push('no-tunnel');
  // 55fbb889 — the SCOPING half, from the measured composite: a DEFINITE
  // non-scoping reads exposed + no-tunnel (two facts, one measurement); an
  // UNKNOWN reads nothing fabricated — the fleet fails closed on the absent
  // `tunnel` token, and a record past its age reads scoping-stale (M3).
  if (enabled && scoping.scoped === false) {
    blockers.push('exposed');
    if (!blockers.includes('no-tunnel')) blockers.push('no-tunnel');
  }
  if (enabled && scoping.scoped === null && scoping.agedOut === true) blockers.push('scoping-stale');
  if (enabled && snap.vncCredentialPresent === false) blockers.push('no-cred');
  return { enabled, blockers };
}

/**
 * d81d129b — what the `tunnel` token in the poll advert actually requires, in
 * one place so the poll, `remote-access status` and the tests cannot drift.
 *
 * The OLD premise — "a local probe cannot prove an outbound binding, so
 * `tunnelOnly` stays false" — had no producer anywhere: no agent could ever
 * emit `tunnel`, so the fleet's `remote-ready` was structurally unreachable
 * (every enabled device read `blocked` forever, while the docs told the
 * operator to wait for a "confirmation" that no code would ever perform).
 *
 * The property the fleet actually needs — "the remote port is unreachable
 * except over the brokered tunnel" — IS locally provable, from two facts this
 * module already reads on every probe:
 *   1. `tunnelBound`: the recorded interface is a `utun` carrying a unicast
 *      address in the tailnet ranges (100.64.0.0/10 / fd7a:115c:a1e0::/48),
 *      so traffic on it rides the operator's tunnel network, not the
 *      LAN/internet — interface KIND is part of the proof (review MINOR-2):
 *      an `en0` with a CGNAT-range address is a misconfigured LAN, not a
 *      brokered tunnel;
 *   2. `firewallScopedToTunnel === true` — the PF anchor passes 5900 ONLY on
 *      that interface, drops it everywhere else, AND is enforced (pf ON +
 *      anchor referenced). Together: the port answers nowhere but the tunnel.
 *
 * BOTH are required — that conjunction is the false-green guard. `null`
 * scoping (an unprivileged poll cannot read pfctl) must NOT emit `tunnel`:
 * the token asserts an enforced boundary, and an unread boundary is not a
 * proven one. The backend still fails closed on its own side (`ready` needs
 * positive `tunnel` AND zero blockers), so an `exposed`/`no-firewall` device
 * never reads ready even when the binding probe itself passes.
 */
export function tunnelAdvertProven(
  snap: Pick<MacRemoteSnapshot, 'tunnelBound' | 'firewallScopedToTunnel'>,
): boolean {
  return snap.tunnelBound === true && snap.firewallScopedToTunnel === true;
}

/** The advert value the agent sends on the poll: `on,tunnel,<blockers…>`.
 *  Emits ONLY closed-vocabulary tokens — a credential has nowhere to go. */
export function remoteAccessAdvertValue(state: { enabled: boolean; tunnelOnly: boolean; blockers: MacRemoteBlocker[]; off?: boolean }): string {
  const out: string[] = [];
  if (state.enabled) out.push('on');
  // A proved-not-listening device advertises `off` (owner ruling 2026-10-30,
  // health-line item 2). `on` always wins a conflict so an ambiguous value can
  // never clear a stored green on the fleet.
  else if (state.off) out.push('off');
  if (state.tunnelOnly) out.push('tunnel');
  out.push(...state.blockers);
  return out.join(',');
}

/**
 * The CHEAP listener probe: is Screen Sharing listening at all?
 *
 * ONE `defaults read`, no pfctl, no kickstart. It exists so every poll can
 * advertise an HONEST `off` (the owner's third health state) at the cost of one
 * subprocess instead of six — and, critically, so `off` is a MEASUREMENT rather
 * than a restatement of local config.
 *
 * WHY IT MUST BE A MEASUREMENT. `config.remoteAccess.enabled` is what the user
 * chose; `ALLOW_SCREENSHARING` is what the OS is actually doing. They diverge
 * whenever someone ticks "Screen Sharing" in System Settings by hand — and in
 * that direction the config is the liar. Trusting config for `off` would let a
 * hand-enabled public VNC listener be advertised as "off", i.e. invisible on
 * the one surface built to show exposure. So:
 *   - `false`  ⇒ advertise `off` (proved nothing is listening).
 *   - `true`   ⇒ run the FULL probe and advertise `on` + blockers, whatever
 *               the config says (that is the hand-enabled case, and it must
 *               show up as `exposed` rather than vanish).
 *   - `null`   ⇒ could not tell: emit NOTHING (absent-never-clobbers). An
 *               unknown never becomes a fabricated `off`, for the same reason
 *               an unknown never becomes a fabricated blocker.
 */
export async function probeMacRemoteListener(io: MacRemoteIo): Promise<boolean | null> {
  try {
    const r = await io.run('defaults', ['read', REMOTE_MANAGEMENT_PLIST, 'ALLOW_SCREENSHARING']);
    return parseAllowScreenSharing(r.stdout, r.code, r.stderr);
  } catch {
    return null;
  }
}

// ── Enable / revert plans (pure args; no execution) ─────────────────────────

/** One planned command. `stdin` carries a payload the command reads from its
 *  stdin (the PF anchor body) — it is NEVER a credential: the whole point of
 *  the credential design is that `kickstart` has no stdin path. */
export interface MacRemoteStep {
  cmd: string;
  args: string[];
  /** Why this step exists, in the device's own terms (surfaced by the CLI). */
  why: string;
  /** Optional stdin payload (firewall rules only). */
  stdin?: string;
}

/**
 * The hardened enable, in the ONE order that is safe: scope the firewall
 * BEFORE the service can listen. If the rule is applied second, the port is
 * briefly public — that ordering is the difference between a policy and a
 * gesture, so it is pinned by test.
 *
 * `vncPassword` is passed in argv because `kickstart` accepts it nowhere else
 * (documented above). Callers must not log the returned args.
 */
export function planMacRemoteEnable(opts: {
  vncPassword: string;
  account: string;
  tunnelInterface: string;
}): MacRemoteStep[] {
  const iface = opts.tunnelInterface;
  return [
    {
      cmd: 'sh',
      args: ['-c', PLAN_PF_ENFORCEMENT_SCRIPT],
      why: 'ENFORCEMENT FIRST — pf ON and our anchor REFERENCED by the main ruleset; without both, every rule below is inert (stock macOS ships pf disabled and references only com.apple/*)',
    },
    {
      cmd: 'pfctl',
      args: ['-a', 'com.digby.brokered', '-f', '-'],
      why: 'FIREWALL — pass 5900 only on the tunnel, drop it everywhere else (macOS cannot bind Screen Sharing to an interface)',
      // The anchor body rides stdin; it is built by planFirewallRule() so the
      // rule text lives in ONE place. Carrying it here (rather than the
      // executor) keeps the plan self-contained and lets a test prove the
      // firewall step precedes every kickstart step.
      stdin: planFirewallRule(iface),
    },
    {
      cmd: KICKSTART,
      args: [
        '-configure',
        '-clientopts',
        '-setvnclegacy',
        '-vnclegacy',
        'yes',
        '-setvncpw',
        '-vncpw',
        opts.vncPassword,
      ],
      why: 'dedicated VNC password (never the account password) so a pre-login session can authenticate',
    },
    {
      cmd: KICKSTART,
      args: ['-configure', '-access', '-on', '-allowAccessFor', '-specifiedUsers', '-users', opts.account, '-privs', '-all'],
      why: 'grant access to the DESIGNATED account only — never -allUsers (ss64 warns that grants very permissive access)',
    },
    {
      cmd: KICKSTART,
      args: ['-activate'],
      why: 'activate the ARD agent so it starts at boot and survives a reboot to the login window',
    },
    {
      cmd: KICKSTART,
      args: ['-restart', '-agent'],
      why: 'restart the agent so the new configuration is live now, not at next boot',
    },
    {
      cmd: 'pfctl',
      args: ['-a', 'com.digby.brokered', '-sr'],
      why: `post-check: read the anchor back (verifies ${iface} scoping) instead of assuming the write landed`,
    },
  ];
}

/**
 * The PF anchor body. ORDER MATTERS: the tunnel `pass` is `quick`, so traffic
 * arriving on the tunnel interface is accepted before the blanket `block`
 * below it can see it; everything else falls through to the block.
 */
export function planFirewallRule(tunnelInterface: string): string {
  return [
    '# com.digby.brokered — managed by Digby (ticket c468f922). Do not edit by hand.',
    `pass in quick on ${tunnelInterface} proto tcp from any to any port 5900`,
    'block drop in quick proto tcp from any to any port 5900',
    '',
  ].join('\n');
}

/**
 * Why the privileged half of this feature cannot run at all, or null when it
 * can. Checked BEFORE a single step runs.
 *
 * WHY THIS EXISTS (defect found 2026-10-29 by running the command on a real
 * Mac, not by review). `planMacRemoteEnable` shells out to `pfctl` (write a PF
 * anchor, enable pf) and to ARDAgent's `kickstart` (configure Screen Sharing).
 * Every one of those needs root. But the agent that owns this config runs as a
 * per-user LaunchAgent, so `remote-access enable` typed in that user's terminal
 * ran the whole plan unprivileged: each step exited non-zero, the fail-closed
 * path reverted, and the operator saw a wall of per-command failures instead of
 * the one fact that mattered — "you are not root". The reverse mistake was
 * equally silent: under `sudo`, `homedir()` is root's, so the command answered
 * "Not paired" about a device that is paired.
 *
 * Fails CLOSED and names the exact remedy. Pure, so it is unit-tested without a
 * Mac and cannot regress into "the plan was attempted anyway".
 */

/**
 * The shim path BOTH installers write (`install.sh` and `macos-pkg/scripts/
 * postinstall`), and the only name for this CLI that is guaranteed to exist.
 *
 * WHY A REFUSAL MUST PRINT THIS AND NOT `digby-agent` (ticket 36d1c99f): the
 * remedy below is the single most-copied line in this file — a user who hit a
 * refusal pastes it straight into a terminal. `digby-agent` reaches PATH only
 * through a global install or `npm link`, and NEITHER install shape does
 * either, so every bare `digby-agent …` we print hands the user
 * `command not found` on top of the failure they were already reading about.
 * The same defect was fixed on the fleet side in
 * `backend/src/modules/digby/imessage/unattended-verdict.ts`
 * (`MAC_AGENT_CLI_PATH`); this is the agent-side half of the same class.
 *
 * Written as `"$HOME/…"` rather than `$HOME/…` because the `sudo` leg expands
 * in the USER's shell before `sudo` resets the environment — see
 * docs/UNATTENDED_DEVICES.md §4.
 */
export const MAC_AGENT_CLI_PATH = '$HOME/Library/Application Support/Digby/bin/digby-agent';

/** The quoted, always-runnable form of this CLI for copy-paste into a shell. */
export const MAC_AGENT_CLI_QUOTED = `"${MAC_AGENT_CLI_PATH}"`;

export function privilegedRunRefusal(opts: {
  /** process.getuid() — undefined on Windows, hence optional. */
  uid: number | undefined;
  /** True when loadConfig() found a usable pairing. */
  paired: boolean;
}): string | null {
  if (!opts.paired) {
    return (
      `Not paired — run \`${MAC_AGENT_CLI_QUOTED} pair\` first (the fleet can only see a paired ` +
      'device). If this device IS paired, you are probably running under sudo: the pairing lives ' +
      "in the invoking user's ~/.config/digby-agent, so use `sudo -E` or run as that user."
    );
  }
  // undefined uid = a platform without getuid; do not invent a refusal for it.
  if (opts.uid === undefined) return null;
  if (opts.uid !== 0) {
    return (
      'Administrator rights are required: this configures ARDAgent (Screen Sharing) and a PF ' +
      `anchor, which are root-owned. Re-run as: sudo ${MAC_AGENT_CLI_QUOTED} remote-access enable ` +
      '<account> [tunnelInterface]. Nothing was changed.'
    );
  }
  return null;
}

/**
 * Full revert: deactivate the channel, clear the dedicated credential, remove
 * the firewall anchor. This is the "revoke path removes the daemon/service and
 * any stored credential, VERIFIED" criterion — the verification is the final
 * read-back commands, not an assumption.
 */
export function planMacRemoteRevert(tunnelInterface: string): MacRemoteStep[] {
  return [
    { cmd: KICKSTART, args: ['-deactivate'], why: 'stop the ARD agent running at boot' },
    { cmd: KICKSTART, args: ['-configure', '-access', '-off'], why: 'deny inbound access' },
    { cmd: KICKSTART, args: ['-stop'], why: 'stop the running agent and helpers' },
    {
      cmd: 'rm',
      args: ['-f', VNC_SETTINGS_FILE],
      why: 'remove the dedicated VNC credential — the revoke is not done while a channel secret remains on disk',
    },
    {
      cmd: 'pfctl',
      args: ['-a', 'com.digby.brokered', '-F', 'rules'],
      why: `clear the anchor (${tunnelInterface}) — a stale pass rule is a credential-free hole`,
    },
    {
      cmd: 'defaults',
      args: ['read', REMOTE_MANAGEMENT_PLIST, 'ALLOW_SCREENSHARING'],
      why: 'VERIFY the revert: read the flag back (expects absent or 0)',
    },
  ];
}

/**
 * Post-revert verification, pure: given the read-back values, is the device
 * clean? Used by the agent's `remote-access disable` output so "revoked" is a
 * claim with a check behind it rather than a printed intention.
 */
export function verifyMacRemoteRevert(reads: {
  allowScreenSharing: string;
  vncFileExists: boolean;
  anchorRules: string;
}): { clean: boolean; remaining: string[] } {
  const remaining: string[] = [];
  const sharing = parseAllowScreenSharing(reads.allowScreenSharing);
  if (sharing === true) remaining.push('ALLOW_SCREENSHARING is still 1');
  if (reads.vncFileExists) remaining.push(`${VNC_SETTINGS_FILE} still exists (dedicated credential not removed)`);
  const pf = parsePfAnchor(reads.anchorRules);
  if (pf.passPorts.includes(5900)) remaining.push('the PF anchor still passes 5900');
  return { clean: remaining.length === 0, remaining };
}

// ── Enable safety rail (ticket 5945f239, mishap 2026-11-25 18:09Z) ───────────
/**
 * THE MISHAP THIS EXISTS FOR. The owner enabled brokered remote access while
 * REMOTELY SCREEN-SHARING their Mac. `planMacRemoteEnable` loads its PF anchor
 * as step 2 — and that anchor's whole point is `block drop … port 5900` on
 * every interface except the tunnel. The owner's live session arrived on a
 * non-tunnel interface, so it died the moment the anchor loaded, and every
 * reconnect was refused with macOS's "Make sure Screen Sharing or Remote
 * Management … is enabled" — while the CLI printed "The channel is up."
 * NOTHING preserved the owner's pre-existing Screen Sharing, NOTHING verified
 * the service was accepting connections after `-restart -agent`, and the
 * fail-closed revert DEACTIVATED Screen Sharing outright (the owner's own
 * channel, taken away by our error path).
 *
 * The three shapes below close exactly that: capture the prior state BEFORE
 * the plan runs, verify the service landed AFTER it, and roll back TO THE
 * PRIOR STATE — never to a blind "off".
 */
export interface MacRemotePreEnableState {
  /** Screen Sharing was enabled before our enable (the owner may be USING it
   *  right now — the mishap case). null = could not read. */
  screenSharingWasEnabled: boolean | null;
  /** A VNC credential file existed before (the owner may have had their own). */
  vncCredentialWasPresent: boolean | null;
  /** screensharingd was listening on 5900 before. null = could not read. */
  listenerWasListening: boolean | null;
  /** Live inbound VNC sessions at capture time (the sessions the enable is
   *  about to sever). */
  liveVncSessions: number;
  /** ISO timestamp of the capture. */
  capturedAt: string;
}

/** Read everything the restore path needs, BEFORE any step of the enable plan
 *  mutates the machine. Read-only; degrades to null per key, never throws. */
export async function captureMacRemotePreEnableState(io: MacRemoteIo): Promise<MacRemotePreEnableState> {
  const [sharing, vncFile, netstat] = await Promise.all([
    probeMacRemoteListener(io),
    io.exists(VNC_SETTINGS_FILE),
    io.run('netstat', ['-an', '-p', 'tcp']),
  ]);
  const port = parseVncPortState(netstat.stdout, netstat.code);
  return {
    screenSharingWasEnabled: sharing,
    vncCredentialWasPresent: vncFile,
    listenerWasListening: port.listening,
    liveVncSessions: port.established,
    capturedAt: new Date().toISOString(),
  };
}

/**
 * Post-enable self-verification (the "is it actually UP" check the mishap
 * lacked). `accepting` is STRICTLY the 5900 listener fact: true only on a
 * positive LISTEN, false when netstat answered and no listener exists (the
 * refusing state), null when the read failed. The other read-backs ride
 * `failures` as warnings — they are already enforced by the plan's own exit
 * codes, and rolling back a HEALTHY listener over a flaky secondary read
 * would re-inflict the very session drop this exists to prevent.
 *
 * THE ONE EXCEPTION (ticket b9e45021): `screenSharingLanded` reports the ARD
 * access flag as its own fact. A DEFINITE negative — the flag read back as 0
 * or was never set — means kickstart "succeeded" while granting access to an
 * account that cannot hold it (the sudo-defaulted "root" shape: macOS ships
 * root disabled). The CLI treats that as a HARD failure and rolls back; a
 * listening port over a wrong-principal grant is not a success. An
 * UNREADABLE flag (null) still only warns, so a flaky read never rolls back
 * a healthy listener.
 */
export function verifyMacRemoteEnableLanded(reads: {
  netstatStdout: string;
  netstatCode: number;
  allowScreenSharing: string;
  allowScreenSharingCode?: number;
  allowScreenSharingStderr?: string;
  vncCredentialPresent: boolean;
}): { accepting: boolean | null; failures: string[]; screenSharingLanded: boolean | null } {
  const failures: string[] = [];
  const port = parseVncPortState(reads.netstatStdout, reads.netstatCode);
  if (port.listening !== true) {
    failures.push(
      port.listening === false
        ? 'screensharingd is NOT listening on 5900 — the service is refusing connections (the 5945f239 shape)'
        : 'could not read the 5900 listener (netstat failed) — landing is UNVERIFIED',
    );
  }
  const sharing = parseAllowScreenSharing(reads.allowScreenSharing, reads.allowScreenSharingCode, reads.allowScreenSharingStderr);
  if (sharing !== true) failures.push('ALLOW_SCREENSHARING did not read back as 1');
  if (!reads.vncCredentialPresent) failures.push(`${VNC_SETTINGS_FILE} is absent — the dedicated credential did not land`);
  return { accepting: port.listening, failures, screenSharingLanded: sharing };
}

/**
 * Post-restore verification for `remote-access disable` when a pre-enable
 * state was recorded: clean means the anchor no longer touches 5900 (pass OR
 * block — an unblocked port is the whole point), the brokered credential is
 * gone, and the service sits in the state the owner had before us (on and
 * LISTENING when Screen Sharing was theirs; off when it was not).
 */
export function verifyMacRemoteRestore(reads: {
  netstatStdout: string;
  netstatCode: number;
  allowScreenSharing: string;
  allowScreenSharingCode?: number;
  allowScreenSharingStderr?: string;
  vncFileExists: boolean;
  anchorRules: string;
  /** The recorded pre-enable Screen Sharing state (what "restored" means). */
  expectScreenSharingOn: boolean;
}): { clean: boolean; remaining: string[] } {
  const remaining: string[] = [];
  const pf = parsePfAnchor(reads.anchorRules);
  if (pf.passPorts.includes(VNC_PORT) || pf.blockPorts.includes(VNC_PORT)) {
    remaining.push('the PF anchor still carries 5900 rules — the port is not unblocked');
  }
  if (reads.vncFileExists) remaining.push(`${VNC_SETTINGS_FILE} still exists (brokered credential not removed)`);
  const sharing = parseAllowScreenSharing(reads.allowScreenSharing, reads.allowScreenSharingCode, reads.allowScreenSharingStderr);
  if (sharing === null) {
    remaining.push('could not read ALLOW_SCREENSHARING back — restore is UNVERIFIED');
  } else if (sharing !== reads.expectScreenSharingOn) {
    remaining.push(
      reads.expectScreenSharingOn
        ? 'Screen Sharing read back OFF — the owner had it ON before the enable'
        : 'Screen Sharing read back ON — the owner had it OFF before the enable',
    );
  }
  const port = parseVncPortState(reads.netstatStdout, reads.netstatCode);
  if (reads.expectScreenSharingOn && port.listening !== true) {
    remaining.push(
      port.listening === false
        ? 'the service is not LISTENING on 5900 — the owner cannot reconnect (the 5945f239 shape)'
        : 'could not read the 5900 listener — restore is UNVERIFIED',
    );
  }
  return { clean: remaining.length === 0, remaining };
}

/**
 * Roll back TO THE OWNER'S PRIOR STATE — not to a blind "off" (the mishap's
 * amplifier: the fail-closed path used to deactivate Screen Sharing the owner
 * was actively using). Ordering mirrors the enable: unblock the network FIRST
 * (flush the anchor), then fix the service. When the prior state is unknown
 * this degrades to the historical full revoke, which is the safe direction
 * for a machine we could not read.
 *
 * HONEST LIMIT, stated once: we deliberately never READ the owner's VNC
 * password or their pre-enable access list, so the restore returns the service
 * to "on, account auth, network-unblocked" — not a byte-exact clone. The CLI
 * says so; a `why` string never claims more than that.
 */
export function planMacRemoteRestore(
  prior: MacRemotePreEnableState | null,
  tunnelInterface: string,
): MacRemoteStep[] {
  const steps: MacRemoteStep[] = [
    {
      cmd: 'pfctl',
      args: ['-a', 'com.digby.brokered', '-F', 'rules'],
      why: `UNBLOCK FIRST — clear the anchor (${tunnelInterface}) so 5900 answers on every interface again; the enable's block rule is what severs live sessions`,
    },
    {
      cmd: 'rm',
      args: ['-f', VNC_SETTINGS_FILE],
      why: 'remove the dedicated VNC credential — account auth is the pre-enable default (a prior owner VNC password is not restorable: we never read it)',
    },
  ];
  if (prior?.screenSharingWasEnabled === true) {
    steps.push(
      {
        cmd: KICKSTART,
        args: ['-configure', '-clientopts', '-setvnclegacy', '-vnclegacy', 'no'],
        why: 'Screen Sharing was ON before the enable — return auth to the account password (undo the legacy-VNC switch)',
      },
      {
        cmd: KICKSTART,
        args: ['-activate'],
        why: 'Screen Sharing was ON before the enable — leave the service ENABLED for its owner (restore, not revoke)',
      },
      {
        cmd: KICKSTART,
        args: ['-restart', '-agent'],
        why: 'restart the agent so the restored configuration is live and accepting connections now',
      },
    );
  } else {
    steps.push(
      { cmd: KICKSTART, args: ['-deactivate'], why: 'Screen Sharing was OFF before the enable (or unknown) — restore the off state' },
      { cmd: KICKSTART, args: ['-configure', '-access', '-off'], why: 'deny inbound access (the pre-enable posture was not accepting)' },
      { cmd: KICKSTART, args: ['-stop'], why: 'stop the running agent and helpers' },
    );
  }
  steps.push({
    cmd: 'netstat',
    args: ['-an', '-p', 'tcp'],
    why: 'VERIFY the restore: read the 5900 listener back (expect LISTEN when the prior state was on)',
  });
  return steps;
}

/**
 * The recovery recipe printed when an enable (or restore) leaves the channel
 * refusing — the mishap's manual escape hatch, documented so it lives in more
 * than one head. Remote Login (SSH) must have been on for lines 1-3; the
 * physical fallback is line 4.
 */
export const REMOTE_ACCESS_RECOVERY_RECIPE = [
  'Recovery (from ANOTHER machine, if this Mac now refuses Screen Sharing):',
  `  1. ssh <user>@<mac>  (needs Remote Login ON)`,
  `  2. sudo pfctl -a com.digby.brokered -F rules   # unblock 5900 immediately`,
  `  3. sudo ${KICKSTART} -activate -restart -agent   # bring Screen Sharing back`,
  `  4. sudo "$HOME/Library/Application Support/Digby/bin/digby-agent" remote-access disable`,
  'If SSH was off too, this needs physical access: Screen Sharing on the console itself.',
].join('\n');

/**
 * Execute a plan. Returns the per-step outcome WITHOUT the argv of any step
 * that carried a secret — this is the one place a careless implementation
 * would echo the VNC password into a log or a result envelope, so the shape
 * itself makes that impossible: a step whose args contain `secret` is reported
 * by `cmd` + `why` only.
 *
 * `secret` is passed in explicitly (not scraped from the plan) so the caller
 * must name the value it is protecting.
 */
export async function runMacRemotePlan(
  io: MacRemoteIo,
  steps: MacRemoteStep[],
  opts: { secret?: string } = {},
): Promise<Array<{ cmd: string; why: string; code: number; ok: boolean }>> {
  const out: Array<{ cmd: string; why: string; code: number; ok: boolean }> = [];
  for (const step of steps) {
    const carriesSecret =
      !!opts.secret && step.args.some((a) => argvContainsSecret(a, opts.secret as string));
    const res = await io.run(step.cmd, step.args, step.stdin ? { stdin: step.stdin } : undefined);
    out.push({ cmd: carriesSecret ? `${step.cmd} (args withheld)` : step.cmd, why: step.why, code: res.code, ok: res.code === 0 });
  }
  return out;
}

/**
 * Guard against the ONE way this module could leak: putting a secret into a
 * log line or an error message. Returns true when `text` contains the
 * credential, so a caller can refuse to log it. Pinned by test — the enable
 * path passes argv through here before any `logger`/`console` call.
 */
export function argvContainsSecret(text: string, secret: string): boolean {
  if (!secret || secret.length < 4) return false;
  return text.includes(secret);
}
