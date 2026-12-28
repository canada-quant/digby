/**
 * Local agent configuration — stored at ~/.config/digby-agent/config.json (chmod 600).
 * Holds the backend URL plus the agent identity issued during pairing.
 */

import { homedir } from 'os';
import { join } from 'path';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'fs';
import { randomUUID } from 'crypto';

export interface AgentConfig {
  apiBaseUrl: string;   // e.g. https://digby.ai/api
  agentId: string;
  agentToken: string;
  /** Stable per-device identity (multi-Mac, 2026-09-24): a uuid generated on
   *  this Mac at first pair and persisted here forever. The backend upserts
   *  on (userId, deviceId), so re-pairing rotates only THIS Mac's token and
   *  never disturbs the user's other Macs. Absent on configs written by
   *  pre-multi-Mac agents (the backend treats those as the legacy device). */
  deviceId?: string;
  /** CDP-attach owner master switch (v0.5.0, ticket 4258335e) — off by default.
   *  The backend's per-task attach param only takes effect when this is true
   *  (or DIGBY_BROWSER_CDP_ATTACH=1 is set). */
  browserCdpAttach?: boolean;
  /** The owner's Chrome remote-debugging port (default 9222). */
  browserCdpPort?: number;
  /** v0.6.3 first-launch permission onboarding stamp: the helper binary
   *  (dev/ino) + agent version the native permission prompts were fired for.
   *  A different binary or version re-arms the onboarding (a reinstall or app
   *  update may need its TCC grants re-made). */
  permissionsOnboarded?: { version: string; dev: number; ino: number; at: string };
  /** e2915963: the grants the agent last ADVERTISED (ax/sr/fda) + when —
   *  written by the run loop each time the state CHANGES so a successor
   *  process (a runtime swap restarts us) can seed its regression baseline
   *  from the predecessor's beliefs instead of reading post-swap state as
   *  "never granted". */
  lastAdvertisedPermissions?: {
    ax: boolean; sr: boolean; fda: boolean; cal?: boolean;
    /** 30d3c366: Input Monitoring (im) and Automation (ae) ride the baseline
     *  for the same reason `cal` does — the successor of a self-update seeds
     *  its post-update comparison from the PREDECESSOR's beliefs, so a grant
     *  the swap orphaned is detectable across the process boundary. */
    im?: boolean; ae?: boolean;
    at: string;
  };
  /** "Unattended / Autonomous use" preset (2026-10-28, owner request on card
   *  oq_f7955582). OFF by default and opt-in per device. `enabled` is set only
   *  by `digby-agent unattended enable` (which applies the preset); the
   *  backup is the CAPTURED PRE-CHANGE state the kill switch restores — it
   *  holds login-window / screensaver / pmset values ONLY, never a password.
   *  The auto-login password itself lives in /etc/kcpassword (root-only, the
   *  file loginwindow reads) and nowhere else. */
  unattended?: {
    enabled: boolean;
    backup?: {
      capturedAt: string; user: string;
      autoLoginUser: string | null; kcPasswordExisted: boolean;
      askForPassword: number | null; askForPasswordDelay: number | null; idleTime: number | null;
      acSleep: number | null; acDiskSleep: number | null; acPowerNap: number | null;
    };
    enabledAt?: string;
  };
  /** BROKERED REMOTE ACCESS (ticket c468f922, owner ruling 2026-10-29). OFF by
   *  default and opt-in per device. `enabled` is set only by
   *  `digby-agent remote-access enable`, which runs the HARDENED plan (firewall
   *  scoping BEFORE the service listens, dedicated VNC password, designated
   *  account only).
   *
   *  ⚠ NO SECRET IS STORED HERE. Unlike `unattended` (whose auto-login password
   *  has to live in /etc/kcpassword because loginwindow reads it before any
   *  session exists), this channel's credential is owned by macOS itself in
   *  /Library/Preferences/com.apple.VNCSettings.txt. This config holds the
   *  NON-secret facts needed to advertise and to revoke: the account, the
   *  tunnel interface, and whether the operator path is the brokered tunnel. */
  remoteAccess?: {
    enabled: boolean;
    /** The designated brokered account (Screen Sharing access is scoped to it;
     *  never -allUsers). */
    account?: string;
    /** The tunnel interface the PF anchor scopes 5900 to. */
    tunnelInterface?: string;
    // d81d129b — `tunnelOnly` is GONE from the config on purpose. It was a
    // saved flag the enable hard-coded to false and the poll copied into the
    // advert, which is exactly why no agent could ever emit `tunnel` (the
    // fleet's remote-ready was structurally unreachable). The binding is
    // PROBED LIVE on every poll instead: the recorded interface must carry a
    // tailnet-range address AND the PF scoping must be proven
    // (remote-access.ts `tunnelAdvertProven` + the 55fbb889 composite).
    // Configs saved by older agents may still carry a stale `tunnelOnly` key —
    // it is simply never read. The ATTESTATION the advert composes from is
    // `scoping` below (55fbb889).
    /** 55fbb889 (0.9.39): the ROOT-VERIFIED scoping record — written by
     *  `remote-access enable` (whose plan proves pf on + anchor referenced +
     *  rules present, as root) and refreshed by a root `remote-access status`.
     *  The unprivileged daemon composes the `tunnel` advert from it plus its
     *  continuous /etc/pf.conf anchor read; it ages out after
     *  SCOPING_ATTESTATION_MAX_AGE_MS (remote-access.ts). */
    scoping?: { scoped: boolean; verifiedAt: string };
    /** The PRE-ENABLE Screen Sharing state, captured BEFORE the enable plan
     *  mutates anything (ticket 5945f239): a failed or disabled enable rolls
     *  the machine back to THIS state, not to a blind "off". Non-secret facts
     *  only — the prior VNC password is never read, so it is never here. */
    preEnable?: {
      screenSharingWasEnabled: boolean | null;
      vncCredentialWasPresent: boolean | null;
      listenerWasListening: boolean | null;
      liveVncSessions: number;
      capturedAt: string;
    };
    enabledAt?: string;
  };
}

// 0.2.0 — adds local browser automation (Playwright) for the browser-agent feature.
// The backend's browser router only routes to a local agent at version ≥ 0.2.0.
// 0.3.1 — computer use: treat screencapture's "could not create image from display"
// as ground-truth Screen Recording denial (CGPreflightScreenCaptureAccess can
// false-positive) so the permission-guidance dialog keeps firing.
// 0.4.0 — local browser runs HEADLESS by default (the chat side panel already
// streams a screenshot of every step); new `browser_pop_out` command relaunches
// it HEADED on the same persistent profile (URL restored) so the user can
// complete a login/2FA. DIGBY_BROWSER_HEADED=1 restores always-headed;
// DIGBY_BROWSER_HEADLESS=1 still forces headless and wins over everything.
// 0.4.2 — computer use typeText: type via REAL keycode events planned by
// computer-keymap.ts (ticket cbaf3e08 — the UnicodeString-override design
// garbled every typed char to 'a' under macOS 26's JXA bridging).
// 0.4.3 — computer use input hardening (ticket 4e4d56ff): clicks verify the
// cursor actually reached the target (read-back + one retry; refuse to click
// blind); scroll accepts an optional x/y target moved+verified before the
// wheel; screenshot geometry is cross-checked (CGDisplayBounds vs NSScreen vs
// image aspect) and clicks/scoll-xy are REFUSED on mismatch instead of being
// scaled with a wrong point size (wrong-display → wrong coordinates).
// 0.4.4 — local browser launches WITH the Chromium sandbox (ticket 88915954):
// Playwright defaults chromiumSandbox off, which passes --no-sandbox — Chrome's
// "unsupported command-line flag" warning in headed pop-outs and a strong
// automation tell on anti-bot surfaces. The macOS Seatbelt sandbox needs no
// setuid helper, so the launch now enables it.
// 0.5.0 — CDP-attach mode (ticket 4258335e — 88915954 ask c): opt-in
// connection to the owner's EXISTING signed-in Chrome via
// chromium.connectOverCDP (they launch it with --remote-debugging-port=9222).
// Two off-by-default gates (owner switch in config.json + per-task attach
// param), tasks run in a DEDICATED NEW TAB, hard safety rails refuse
// credential fields + form submits, close() closes only our tab(s) and
// DISCONNECTS (never quits their Chrome), every observation reports the actual
// mode. The backend gates attach dispatches on agent ≥ 0.5.0.
// 0.6.0 — Mac permission onboarding + self-diagnostics (ticket 2f646c10):
// the agent advertises {ax, sr, fda, relaunch} on EVERY poll (and at pair
// time), so the Account → Integrations card shows live TCC status with
// Open System Settings / Reveal DigbyHelper buttons (backend route
// POST /agents/:id/permission-action → permission_relaunch | permission_open_pane
// | permission_reveal). The FDA gate at startup is GONE — the agent keeps
// polling when Full Disk Access is missing (the card live-updates as the user
// grants it; chat reads fail with a clear permission error until then). A
// bundle swap under the running helper (app update) or 3+ consecutive verified
// cursor mis-lands while Accessibility reports granted trip relaunch — the
// backend's Relaunch helper button restarts the agent, and launchd's KeepAlive
// brings it back from the CURRENT bundle (self-heal).
// 0.6.1 — multi-display capture + owner-presence facts (cu-diag 2026-09-25
// fix #1/#6/#9): computer_screenshot captures the display that OWNS the
// frontmost window (pointer's display, then main, as fallbacks — the
// 2026-09-25 incident: a lid-closed MacBook kept its built-in panel as
// CG-main while TextEdit opened on the external Dell, so every frame was
// byte-identical while every keystroke landed) and stamps {displayId,
// displayIndex, displayCount, imageWidth, imageHeight,
// frontmostWindowDisplayId, hidIdleSeconds, remoteSession} on every result;
// clicks translate through the captured display's CG bounds. hidIdleSeconds
// excludes the agent's own posted events. DIGBY_CAPTURE_DISPLAY=main
// restores the always-main capture.
// 0.6.2 — review of the 0.6.1 wave (2026-09-25): the captured-PNG pixel
// check is REAL (the `displays` JXA action emits NUMERIC backing pixels via
// CGDisplayModeGetPixelWidth/High — the bridge returned strings and
// CGDisplayPixelsWide is point-sized on HiDPI, so 0.6.1's check never
// matched; the TS side Number()-coerces and accepts point size × integer
// scale; identical panels → ambiguous, never re-attributed by guess); the
// System Events frontmost-window probe is a separate parallel osascript
// (5 s) so an Automation stall cannot kill the display-topology read;
// remote-session kinds are separable. Kill switches:
// DIGBY_CAPTURE_PIXEL_CHECK=off, DIGBY_FRONT_WINDOW_PROBE=off,
// DIGBY_REMOTE_SESSION_IGNORE=<kinds|all>.
// 0.6.3 — first-launch permission onboarding (owner 2026-09-26: "shouldn't
// the macOS client request all necessary system settings changes the first
// time you install?"): once per helper BINARY (config permissionsOnboarded —
// a reinstall/update re-arms it) the agent fires the NATIVE Accessibility
// prompt (AXIsProcessTrustedWithOptions, pre-lists DigbyHelper) and the
// native Screen Recording prompt (a throwaway screencapture), opens Full Disk
// Access with the helper revealed, and shows ONE checklist of whatever is
// still missing. Never a gate. The advertised `sr` flag now prefers the
// screencapture ground truth (macOS 26's preflight cannot see Screen
// Recording) and re-probes on the status TTL while denied.
// DIGBY_PERMISSIONS_ONBOARD=0 disables the prompts (log only).
// 0.7.0 — calendar read path (ticket 1ea9a120): calendar_list_events command
// + a `cal` TCC advert key derived from real calendar reads (absent until the
// first read happens — the same never-clobber contract as 2f646c10).
// 0.7.1 — read-engine swap (same ticket): EventKit over the ObjC bridge
// (ASOC) replaces the broken JXA Calendar.app automation bridge; auth-tier
// gate added, contract unchanged.
// 0.7.2 — bridge-language swap (same ticket): JXA measured DEAD on both
// controlled macOSes (ek6: macOS 26.6.2 AND 14.5, 'Object is not a
// function' on the EKEventStore construction); the read now runs as
// AppleScript-ObjC (osascript -e, no -l JavaScript) with a strict
// auth-tier gate — only tiers 3 (full access) and 5 (defensive future
// full-access) read; 4 (write-only, the silent-zero trap) and 0 (not
// determined) deny fast as calendar-denied. Never-throws contract
// unchanged.
// 0.7.3 — sign-in guard (owner directive 2026-10-07): examplelabnodembp2 is NOT
// signed in to the owner's Apple account and holds none of their events —
// a zero-calendars Mac now classifies as no-calendar-account instead of a
// silent empty success; calendar services are only trusted on signed-in
// Macs (Pauls-MBP, home Mac mini).
// 0.8.0 — self-update (ticket 4e75cdea, 2026-10-08): the backend's poll/pair
// responses carry an additive `update` block when this agent is older than
// the released one; this agent verifies the artifact (sha256 + tarball
// version), builds + smoke-tests the new tree, swaps itself with the prior
// tree kept for rollback, arms a health watchdog and restarts via launchd
// KeepAlive. Only self-managed (tarball/install.sh) installs self-swap —
// .app-bundled, /Library/Digby and dev checkouts are excluded. Kill switch:
// DIGBY_SELF_UPDATE=0. Bootstrap note: agents BELOW 0.8.0 have no updater —
// the last manual push to the fleet brings them to 0.8.0 and everything
// after that is automatic.
// 0.8.2 — Node 24/25/26 install fix (ticket a9a74086): better-sqlite3
// 11.10.0 shipped darwin prebuilds only for Node ABI 108/115/127/131
// (Node 18–23) — on newer Node (current Homebrew installs 26) the install
// fell to node-gyp and died on removed V8 APIs ("No prebuilt binaries found
// (target=26.0.0 …)"). Bumped to better-sqlite3 12.11.1 (prebuilds for ABI
// 127/137/141/147 = Node 22/24/25/26; JS API unchanged) and raised the
// engines floor 18 → 20; install.sh preflights the Node major and explains
// native-build failures. NATIVE DEP CHANGED → this is a MANUAL release
// (self-update's native carry refuses a dep-version change by design,
// ticket 0e4c9601): minUpdaterVersion 0.8.2 — existing Macs move to 0.8.2
// via the one-line installer (Account → Integrations → iMessage), not
// self-update.
// 0.8.3 — npm >= 12 install-scripts fix (ticket 8bcd1c4a): npm 12 blocks a
// dependency's install scripts unless the project's package.json carries
// allowScripts — with none, `npm install` completes "up to date" WITHOUT
// building better_sqlite3.node (fresh install) or rebuilding a stale-ABI
// one (Node-major upgrade over an existing tree), and the selftest then
// fails with a message that guessed "signature refused?" while discarding
// the child's real dlopen error. package.json now ships allowScripts;
// install.sh probes the built addon in a fresh child and rebuilds it when
// missing/unloadable; the selftest prints the child's actual error.
// 0.9.0 — Digby-named runtime (ticket 51d8dbe0): the launchd service runs a
// copy of the node interpreter named DigbyAgent at
// ~/Library/Application Support/Digby/bin/DigbyAgent (stable path OUTSIDE
// the self-update swap tree), so the Full Disk Access entry the user adds
// reads "DigbyAgent" instead of a generic "node" (which also over-scoped
// the grant to EVERY node process on the Mac). install.sh writes
// .node-origin (the real node path) so self-update's npm lookup still
// finds npm-cli.js; the fda-check subcommand lets install.sh probe the
// grant through the new binary and skip the add-the-file dance on re-runs.
// better-sqlite3 stays 12.11.1 — a NORMAL self-update release.
// 0.9.1 — installer/app duality release (ticket 933e6ca4): the installer
// now REMOVES the desktop app's bundled-agent plist (bootout alone let
// launchd resurrect the stale helper at every login — the persistent
// "update the agent" nag), the 45s post-install restart runs only when a
// permission was just granted (never on --update-only), and the agent
// retires the bundled plist itself on startup (retire-bundled-helper.ts)
// so already-installed Macs heal via self-update. probeScreenRecording and
// the live capture now detect the solid-black placeholder frame macOS
// hands a TCC-orphaned binary (a replaced helper's grant died with the old
// binary) instead of advertising Screen Recording ✓ while blind, and the
// permission hint names the real binary (DigbyAgent/DigbyHelper).
// 0.9.2 — single-agent convergence (ticket 405927c9, "streamline it"):
// every install shape that can never self-update is now retired by the
// self-managed agent — not just the .app-bundled helper but ALSO the
// /Library/Digby .pkg install (its served .pkg froze agent 0.1.0 for four
// months, never updates itself, and polls with the same token, flapping
// the Mac's reported version — the "still says I have old 0.63" report).
// The .pkg agent itself never retires anything (identity guard: it yields
// in postinstall to a self-managed install; the bundled helper keeps its
// own guard from 933e6ca4). The .pkg builder now stamps the AGENT version
// (not a hardcoded 0.1.0), gives the installer a title ("Digby iMessage
// Agent" — no more nameless "Installer installed ''"), and refuses to
// build a .pkg/DMG bundling an agent older than the release manifest.
// 0.9.3 — running-agent stamp + installer verification (ticket c6e91d19):
// the one-line updater "completed" while the Mac kept reporting 0.6.3 — a
// stale app-bundled helper stayed the only running poller (the served 0.1.10
// desktop app has no self-managed guard and its one-click re-registers the
// bundled job at any time), and nothing in the installer could tell. The
// agent now stamps ~/.config/digby-agent/running-agent.json (version, pid,
// entry) first thing in runLoop; install.sh waits for the stamp to name the
// installed tree's version (one kickstart retry, then a LOUD failure with
// next steps instead of silent success). The idle poll loop re-runs the
// bundled-helper retire every 5 min so an app re-registration mid-run is
// cleaned within minutes, not at next reboot. NORMAL self-update release
// (no native dep change; minUpdaterVersion stays 0.8.2).
// 0.9.4 — installer verification HARDENED (post-merge adversarial review of
// 5e8d73fc / upstream change): the 0.9.3 wait loop could falsely FAIL (an
// apostrophe in the tree path broke the interpolated JS literal — a home
// like /Users/O'Brien made every install "THE AGENT DID NOT COME UP"; a
// symlinked invocation compared a logical path against the agent's
// realpaths entry) and falsely PASS (a stale same-version stamp from a dead
// pid verified instantly — the silent-success class this ticket exists to
// kill). All paths now cross into node via $ENV per the file's own line-124
// convention, the stamp is invalidated before `launchctl load`, the
// verifier requires a LIVE pid (kill -0), and the entry match accepts the
// realpathed tree. Same-version re-release: every Mac on ≤ 0.9.3 takes it.
// 0.9.5 — SELF-CONTAINED RUNTIME (ticket 21c68e74, 2026-10-23): the CLI
// installer copied the HOMEBREW `node` verbatim as the launchd runtime
// (~/…/Digby/bin/DigbyAgent) — a KEG-COUPLED build (LC_LOAD_DYLIB
// @rpath/libnode.147.dylib through @loader_path/../lib, ~100
// /opt/homebrew/opt/* deps), so `brew upgrade node` (SONAME bump) or
// `brew cleanup` left the service with the ticket's dyld crash-loop and
// the Mac silently "offline — last seen 5h" (all computer_task dispatches
// [COMPUTER TASK — UNAVAILABLE] while the Mac was awake). BOTH ends fixed:
// install.sh now detects a coupled interpreter via otool and installs the
// OFFICIAL self-contained build of the same version (sha256-verified
// against nodejs.org SHASUMS256.txt) as DigbyAgent, and the agent
// (src/runtime-dylib.ts) self-heals an EXISTING coupled runtime on its
// first idle poll — stage the official build, SELFTEST under the new
// binary, swap at the stable path, exit 1 → launchd relaunches from it
// (a failed heal is never fatal; the old binary keeps polling). The
// .node-origin contract, stable path, binary name and TCC story
// (51d8dbe0/933e6ca4) are unchanged. Native deps unchanged
// (better-sqlite3 12.11.1); floor stays 0.8.2.
// 0.9.6 — owner-presence classifier uses TWO CLOCKS (ticket
// 81105154): the raw HID idle is read inside the `displays` JXA, but
// humanIdleSeconds was called with Date.now() AFTER the whole screenshot
// pipeline (front-window probe + screencapture + sips — 2–8 s later), which
// shifted eventAt forward past the own-input interval end (+ 1.5 s slack)
// and made the agent's own click/type read as "human input N s ago" — the
// backend owner-presence gate then latched unattended machine runs
// camera-only (one-way) in exactly the owner-absent windows they exist
// for. classifyHidReading now receives the moment the OS value was read
// (topoReadAt / the ioreg stamp); no stamp → falls back to the report
// clock (pre-fix behavior, never a silently widened own-input window).
// Follows the 0.9.5 self-contained-runtime release (21c68e74): the
// classifier notes below describe the SECOND fix in this line.
// NORMAL self-update release (no native dep change; floor stays 0.8.2).
//
// 0.9.12 (ticket c468f922) — the FIRST release that actually ships the
// `remote-access` subcommand. Why that needs saying: 2a3b4bb80c and 335706fd64
// added the whole brokered-remote-access feature straight into
// imessage-agent/src at version 0.9.11, WITHOUT bumping this constant or
// re-publishing the tarball. The result was a release that could never reach
// anyone: the served tarball was still the old 0.9.11 build (zero occurrences
// of `remote-access`), and the advert gate is strictly-newer, so no Mac was
// ever offered an update — and every Mac already AT 0.9.11 stayed there. The
// command existed in git and on no device. Hence the bump.
//
// 0.9.20 (ticket 36d1c99f) — the agent's OWN runtime output was still handing
// the user a bare `digby-agent` remedy. `privilegedRunRefusal` printed
// "sudo digby-agent remote-access enable <account>" and four `index.ts` sites
// printed bare `digby-agent pair|unattended disable|remote-access disable|
// remote-access status`. Both installers put the shim at
// ~/Library/Application Support/Digby/bin/digby-agent and NOTHING adds that
// directory to PATH, so on a stock install every one of those lines answered
// `command not found` — a refusal message teaching the user a command that does
// not resolve. They now print the absolute path via MAC_AGENT_CLI_PATH. Bumped
// (not republished in place) because the advert gate is strictly-newer: a
// same-version republish reaches no device.
//
// 0.9.21 (ticket bcdf5d2f) — the enable could only ever succeed on a Mac where
// the operator ALREADY knew to run `sudo -v` in that same terminal. The gate was
// `sudo -n true` and `-n` means NEVER PROMPT, so a stock Mac failed it and the
// refusal said "run it in a terminal where sudo is already authorised" — while
// docs/UNATTENDED_DEVICES.md simultaneously forbade the obvious workaround,
// because prefixing the enable with `sudo` makes $USER root and configures
// auto-login for root (a machine that then boots to the login window can never
// complete that login). Two opposite hidden prerequisites, neither on the card:
// the owner's "still very messy setup flow.. normal users wouldnt know to run
// sudo prefix to command". `applyMacPreset` now asks for the rights itself via
// `ensureAdminRights` → `sudo -v` attached to the user's terminal (MacIo
// .runInteractive, stdio inherit), and the CLI says the prompt is coming before
// it appears. No second command, no `sudo` prefix, nothing to look up.
//
// 0.9.23 (ticket e530220e) — 0.9.22 shipped the three reporting fixes (admin via
// group membership not `sudo -n`; an absent ARD key reads a measured `off`; the
// pre-login reason is printed, not a hover-only title). Re-published because the
// 0.9.22 tarball carried a package-lock.json still stamping 0.9.21 — the lock
// ships INSIDE the artifact, so the release misstated its own version (caught by
// adversarial review, not by CI: only package.json was checked). Bumped rather
// than republished in place because the advert gate is strictly-newer, so a
// same-version republish would reach no device. publish-agent-tarball.sh now
// verifies BOTH files' versions before it will publish.
//
// 0.9.26 (AGT-6, port of public 2bc1ee4 / #111) — the frontmost app's
// accessibility elements ride every computer_screenshot (computer-ax.ts →
// the bundled digby-ax helper) and the new computer_ax_action command acts on
// one element. The backend accepts elements / dispatches computer_ax_action
// only from >= 0.9.26 (AX_ACTION_DISPATCH_MIN_AGENT_VERSION). The tarball
// carries no helper: a self-updated Mac uses the one inside an installed
// /Applications/Digby.app (the next DMG), else stays screenshot-only.
//
// 0.9.27 (AGT-2, B1 port of public 769d2a7 / #112) — iMessage INBOUND: a small
// forwarder beside the command long-poll (inbound.ts + inbound-chatdb.ts, read-
// only on chat.db) posts NEW incoming iMessages from the contacts the owner
// allowlisted in Digby (Account → Integrations → iMessage) to
// /imessage/agent/inbound; nobody else's messages leave the Mac, history is
// never replayed (a persisted ROWID watermark), and an older backend (404) or
// an empty allowlist means the forwarder stays idle.
//
// 0.9.28 (AGT-3, ticket 5945f239) — remote-access enable HARDENING, after the
// 2026-11-25 lockout: the enable now (1) captures the pre-enable Screen
// Sharing state BEFORE any privileged step and persists it (a rollback and
// `disable` restore THAT state, never a blind "off"); (2) warns BEFORE the
// password prompt that running it drops live Screen Sharing sessions (the PF
// anchor blocks 5900 off-tunnel by design); (3) self-verifies after the
// service restart that screensharingd is LISTENING on 5900 — a refusing
// service rolls back and prints the SSH recovery recipe instead of printing
// "up"; (4) reports prelogin_input honestly at completion (the channel serves
// an operator through the tunnel, never agent input at the login window).
// 0.9.29 (2026-11-30) — macOS Calendar permissions fix: delegates Calendar
// reads, status checks, and tier-0 consent requests to Digby.app's native
// EventKit bridge (~/Library/Application Support/Digby/calendar.sock) when
// Digby.app v0.2.4+ is running, and upgrades headless tier-0 consent requests
// from AppleScript-ObjC (which failed with -1723 on ObjC completion blocks) to
// native Swift EventKit. Also nudges Digby.app's EventKit consent dialog when
// the user clicks "Open Calendars" in Account → Integrations.
// 0.9.30 (2026-12-01, ticket 6f19803c) — the 0.9.29 "native Swift EventKit"
// 0.9.34 (2026-12-02, ticket d81d129b) — THE TUNNEL PRODUCER: `remote-ready`
// was structurally unreachable (no agent could ever emit the `tunnel` token —
// enable saved a hard-coded tunnelOnly:false and the poll copied it). The
// binding is now PROBED LIVE on every poll/status: the recorded tunnel
// interface must carry a tailnet-range address (100.64.0.0/10 or
// fd7a:115c:a1e0::/48) AND the PF anchor must be enforced before `tunnel` is
// advertised; `remote-access status` names the actual cause when it is not,
// and `remote-access enable` prints what the fleet will really show.
// 0.9.32 (2026-12-02, ticket b9e45021) — remote-access enable refuses silent
// defaults: the account is REQUIRED (a bare `sudo … enable` used to scope to
// process.env.USER = root, an account macOS ships disabled, while printing
// SELF-CHECK PASSED over a grant that never landed); the tunnel interface is
// resolved from the LIVE table — auto-detected only when exactly one utun
// carries a tailnet-range address, else refused with the candidate list — and
// an explicit interface must exist in `ifconfig -l` before any privileged step
// (the old literal "utun" is not an interface name, so its PF rule matched no
// traffic); a definite ALLOW_SCREENSHARING negative now fails the self-check
// hard and rolls back; probe/status/poll no longer default to the literal and
// a rule bound to a nonexistent interface reads as NOT scoped.
// 0.9.31 (2026-12-01, ticket 6e72d4f4) — multi-display capture surface (re-released on top of the 0.9.30 calendar fix):
// computer_screenshot accepts a per-call `captureDisplay` param
// ('auto'/'main'/'frontmost'/'pointer', a 1-based index, or an app/window
// NAME — the display that window is on, resolved by the new window_display
// JXA probe); the observation enumerates EVERY display (`displays`) plus the
// frontmost window's frame and a loud `captureWarning` when the frontmost
// window is not on any enumerated display (the mac-host incident:
// displays=1 [external only] while the windows lived on the unlisted
// built-in — wallpaper-only frames, silently).
// 0.9.32 (2026-12-02, ticket 2f775bfa) — CLI surface repair: the usage
// banner now lists EVERY subcommand (0.9.31 listed 6 of 8 — `remote-access`
// and `unattended` executed but were undiscoverable from the banner), and
// `calendar_consent_status` is a real CLI subcommand sharing one body with
// the bridge request of the same name (the request existed since 2026-11-06,
// but no command could read consent state back: guidance citing the CLI
// spelling hit the usage banner instead of an answer).
// 0.9.33 (2026-12-02, ticket a52f7c08) — fda-check/status TCC-attribution
// fix: a chat.db probe run from a Terminal/SSH shell is charged by macOS to
// the LAUNCHING app ("responsible process"), so `digby-agent fda-check`
// reported FDA_MISSING ("grant Full Disk Access to this helper") from
// Terminal while the launchd DigbyAgent daemon was reading chat.db fine —
// a false negative that instructed a security change that was already
// correct. fda-check now answers FDA_OK / FDA_MISSING (launchd-like context,
// where the claim is valid) / FDA_UNVERIFIED (Terminal/SSH context — names
// the likely responsible process via src/tcc-context.ts, prints the daemon's
// running-agent stamp state, and points at the authoritative verdict: the
// daemon's own reads on the Digby integrations card). status() labels the
// same case. Exit codes: 0 granted, 3 denied-in-helper-context, 4
// denied-in-terminal-context — install.sh only checks exit 0 (`&& FDA_OK=1`),
// so installer behavior is unchanged. checkAccess() also returns the raw
// observed error. Pure TS — a NORMAL self-update release.
// 0.9.35 (2026-12-02, ticket c3c85c5b, folded onto the 0.9.34 tunnel-producer release — which itself carries the 0.9.33 base) — the
// daemon becomes the authority on its own TCC state: a 0600 control socket
// (agent-control.ts) answers doctor / calendar_consent_status / chatdb from
// the DAEMON process, so `digby-agent fda-check`/`status` typed in Terminal
// no longer read the launching shell's Terminal context at all — the
// a52f7c08 attribution labels are kept and printed only when the daemon is
// unreachable. New `digby-agent doctor` (plain / --json / --open <pane>): the
// authoritative permission self-report with version-aware pane titles (macOS
// 15+ renamed Screen Recording → "Screen & System Audio Recording") and a
// never-silent pane-opener fallback chain; fda-check's exit 4 FDA_UNVERIFIED
// now also covers a reachable daemon whose probe errored (a failed probe is
// not a verified denial, mirroring 2f775bfa's readable:null rule); the CLI
// manifest renders from cli-commands.ts (the ONE list, carrying 2f775bfa's
// exact sub-parser syntax); the calendar_consent_status CLI asks the daemon
// first and falls back to the shared non-requesting body with a context
// label when it is down. Review round 2 folded: the yield path never unlinks
// a live daemon's socket (owned flag), malformed daemon reports never crash
// doctor, and prototype-key ops are refused like unknown ops.
// (0.9.35 — not 0.9.34 — per the fleet release-sequencing steer: 0.9.34 is
// d81d129b's tunnel-producer release, which boards first; this release
// boards second.)
// 0.9.37 (2026-12-02, ticket 79eb19de) — Apple Calendar consent-request
// honesty: Digby.app's calendar.sock `request` handler wedged its in-flight
// latch after one 60s timeout (every later request answered
// {ok:true,tier:0,timedOut:false} instantly — the shape the 2026-12-02 live
// probe caught on all 4 Macs) and never activated the app before asking, so
// a background-launched Digby.app never surfaced the Calendars prompt.
// Agent side: `alreadyInFlight` responses classify as dialog-open (a request
// is already open), NOT dispatched; the episode records the answering
// Digby.app version (absent = pre-0.2.5 app — the old-app signature);
// pre-0.9.30 consent episodes (deleted idioms swift-full-access/none/…) are
// flagged stale and never suppress a fresh request; a tier-0 read
// bound-waits the just-fired request so the payload carries the fresh
// observation. Needs Digby.app 0.2.5 for the app-side latch/activation fix;
// on a 0.2.4 app the backend copy says "update the Digby desktop app",
// never "install a fixed agent". (0.9.34/0.9.35/0.9.36 were taken by the
// d81d129b train release, upstream change and upstream change — this is the next free
// number, per the version-collision steer.)
// 0.9.38 (2026-12-02, ticket 0bbd8a39) — enable commands refuse omitted
// boundary/principal args instead of silently defaulting them:
// `unattended enable <loginUser>` (macOS and the Windows twin alike) never
// defaults the principal from $USER/$USERNAME (under sudo that is root — the
// wrong-principal auto-login trap), and the Windows `remote-access enable`
// requires its <tunnelCidr> instead of silently exposing 3389 to the shared
// CGNAT block. The usage banner, the Account card and the backend verdict
// all print the required-arg forms. Pure TS — a NORMAL self-update release.
// 0.9.39 (2026-12-03, ticket 55fbb889) — readiness ATTESTED, not inferred:
// the remote-access advert's `tunnel` mark and the exposed/no-tunnel blockers
// derive from the MEASURED scoping composite (root-written `scoping` record +
// continuous /etc/pf.conf anchor read + live pfctl when root), never the
// config `tunnelOnly` echo (which enable wrote false and nothing ever set
// true — remote-ready was unreachable for every correctly-enabled device).
// The app-firewall `no-firewall` blocker is retired (screensharingd is
// auto-permitted by it; the PF anchor is the boundary). A root
// `remote-access status` re-attests the scoping record. Released in the
// coordinated 0.9.39 slot (0.9.38 is lane aed38940's upstream in the same
// queue, per the supervisor version-split steer), on top of the landed
// 0.9.34 tunnel producer + 0.9.35 daemon-authoritative + 0.9.37 calendar
// releases — the rebase onto 5bc768d919 preserves that whole lineage.
// Repacked 2026-12-03 from identical members: the first gzip stream tripped
// the airgate's raw-stream AGX word-boundary coincidence (class B1 — binary
// noise, members clean; a fresh stream re-rolls it).
// 0.9.40 (2026-12-07) — SOTA local browser hardening (deep Shadow DOM +
// multi-frame form-first snapshots, select_option, press_key, wait with CDP
// attach Enter-key rail) AND macOS Calendar bridge fixes (probe real socket
// liveness so a stale calendar.sock no longer blocks launching Digby.app,
// preserve Digby.app's calendar-never-requested / calendar-denied verdict +
// client instead of falling back to bare-Node osascript stderr, record nudge
// episodes, and auto re-arm tier-0 consent when Digby.app is newly installed
// or updated past unentitled <=0.2.6 builds).
// 0.9.41 (2026-12-12) — local files: each configured allowed folder is reported
// as ok, missing, not_accessible or rejected instead of being silently dropped,
// and the folder list exposes the device's allowed folders (ticket f6278c92).
// Re-versioned from a same-version 0.9.40 republish: the advert is strictly
// newer only, so an unchanged version would never reach Macs already on 0.9.40.
// 0.9.42 (2026-12-12) — screenshots on a display-asleep Mac: after the wake nudge
// the TARGET display is re-captured and the lit frame replaces the stale black one,
// and a solid frame on an asleep display (CGDisplayIsAsleep) is reported as an
// asleep warning instead of a missing Screen Recording grant (ticket 9b5d318e).
// Re-versioned because the advert is strictly-newer only: 0.9.41 is already served.
// 0.9.44 (2026-12-13; 0.9.43 is the signed-runtime release of todo 281b2cbf) — the same conviction is withheld when a solid frame arrives
// while a live (non-loginwindow) app's Accessibility tree is readable: the frame
// is served with an unverified-capture warning (9b5d318e item 2).
// 0.9.45 (2026-12-14, ticket abd3deba) — normalizeHandle rejects control/format characters (C0/C1/Cf) instead of
// digit-stripping them into an allowlisted handle; parity with backend inbound/handles.ts.
// 0.9.46 (2026-12-14, todo 281b2cbf) — self-update applies the Digby-signed runtime from the NEW tree (signed-runtime.ts); carries 0.9.45's normalizeHandle fix.
// 0.9.47 (2026-12-22) — stop recurring 6 h macOS Screen Recording re-prompts from the passive status poll: preflightMacPermissions() never calls probeScreenRecording()/screencapture when captureTruth is false (macOS TCC binds Screen Recording per process, so polling a denied process can never self-heal).
export const AGENT_VERSION = '0.9.47';

const CONFIG_DIR = join(configHomeDir(), '.config', 'digby-agent');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

/**
 * Which `$HOME` the agent's config lives under.
 *
 * WHY THIS IS NOT JUST `homedir()` (defect found 2026-10-29 while trying to
 * enable brokered remote access on a real Mac). Two facts collide:
 *   • `remote-access enable`/`disable` MUST run as root — they write a PF
 *     anchor, enable pf, and drive ARDAgent's `kickstart`.
 *   • the pairing config (`config.json` + `device-id`) lives in the USER's
 *     `~/.config/digby-agent`, written by the agent, which runs as a
 *     LaunchAgent in that user's session.
 * So under plain `sudo`, `homedir()` becomes ROOT's, the config is not found,
 * and every privileged subcommand answered "Not paired — nothing to disable."
 * — indistinguishable from a genuinely unpaired device. That is a refusal that
 * sends the owner chasing a pairing problem they do not have.
 *
 * `SUDO_USER` is set by sudo to the invoking account; using ITS home keeps the
 * agent's own (unprivileged) launchd run byte-identical — no SUDO_USER there —
 * while making the privileged path read the same config the agent wrote.
 * Deliberately does NOT consult `$HOME` override: argv-shaped config injection
 * is how a root-owned tool gets pointed at an attacker's directory.
 */
function configHomeDir(): string {
  const sudoUser = (process.env.SUDO_USER || '').trim();
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (!isRoot) return homedir();
  // Root with no (or an implausible) SUDO_USER is a genuine root login: root's
  // own home is then the honest answer, and the "Not paired" refusal is real.
  if (!/^[a-z_][a-z0-9_.-]*$/i.test(sudoUser) || sudoUser === 'root') return homedir();
  // Prefer the invoking account's real home. /Users/<user> is the macOS
  // convention, but resolve-and-verify rather than assume: a home that does not
  // exist would silently restore the exact bug this fixes.
  for (const candidate of [join('/Users', sudoUser), join('/home', sudoUser)]) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* fall through to the next candidate */ }
  }
  return homedir();
}

export function configPath(): string {
  return CONFIG_PATH;
}

export function loadConfig(): AgentConfig | null {
  try {
    if (!existsSync(CONFIG_PATH)) return null;
    const raw = readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<AgentConfig>;
    if (!parsed.apiBaseUrl || !parsed.agentId || !parsed.agentToken) return null;
    return parsed as AgentConfig;
  } catch {
    return null;
  }
}

/**
 * Re-read the config from disk, falling back to what the caller already holds.
 *
 * TICKET 11b6974f — WHY THE DAEMON MUST DO THIS. The interactive subcommands
 * (`unattended enable` / `disable`, `remote-access …`) run in a SEPARATE
 * process and persist their choice by rewriting config.json. The long-running
 * poll loop used to read the config ONCE at startup and keep that snapshot in
 * a closure for the life of the process, which produced two coupled failures:
 *
 *   1. the agent kept advertising the PRESET IT BOOTED WITH, so an owner who
 *      ran `unattended enable` never saw the fleet flip — the loop's own probe
 *      passed `enabled: false` forever; and
 *   2. worse, the loop writes back to config.json on its permission-baseline
 *      change (`saveConfig({ ...config, lastAdvertisedPermissions })`) using
 *      that SAME stale snapshot — silently ERASING the `unattended` block the
 *      CLI had just written. The preset then looked never-configured even
 *      after a relaunch.
 *
 * A missing or unreadable file keeps the previous value: a transient read
 * failure must not wipe the agent's identity mid-run (loadConfig already
 * returns null for a parse error, so a torn concurrent write is safe here).
 */
export function reloadConfig(previous: AgentConfig): AgentConfig {
  return loadConfig() ?? previous;
}

export function saveConfig(config: AgentConfig): void {
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
  try {
    chmodSync(CONFIG_PATH, 0o600);
  } catch {
    /* best-effort */
  }
}

/** Remove the saved config (e.g. after the token is revoked) so the agent re-pairs. */
export function clearConfig(): void {
  try {
    if (existsSync(CONFIG_PATH)) rmSync(CONFIG_PATH);
  } catch {
    /* best-effort */
  }
}

/**
 * Multi-Mac (2026-09-24): the stable per-device identity. Persists SEPARATELY
 * from the pair config (its own file) so unpairing (clearConfig) does NOT
 * lose the identity — a re-pair on the same Mac rejoins the SAME device row
 * instead of minting a new one.
 */
const DEVICE_ID_PATH = join(CONFIG_DIR, 'device-id');

/** This Mac's stable device id — generated once, persisted forever. */
export function getDeviceId(): string {
  try {
    if (existsSync(DEVICE_ID_PATH)) {
      const existing = readFileSync(DEVICE_ID_PATH, 'utf8').trim();
      if (/^[A-Za-z0-9-]{8,64}$/.test(existing)) return existing;
    }
    if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
    const fresh = randomUUID();
    writeFileSync(DEVICE_ID_PATH, fresh + '\n', { mode: 0o600 });
    try { chmodSync(DEVICE_ID_PATH, 0o600); } catch { /* best-effort */ }
    return fresh;
  } catch {
    // Unwritable disk — a per-process id still gives this pair a unique row.
    return randomUUID();
  }
}
