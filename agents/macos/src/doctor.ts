/**
 * digby-agent doctor (ticket c3c85c5b) — the authoritative permission
 * self-report, and the shared verdict/consent cores the CLI cases pin.
 *
 * WHY THIS EXISTS — TCC ATTRIBUTES THE PROBE TO THE RESPONSIBLE PROCESS.
 * `fda-check`/`status` typed in Terminal printed FDA_MISSING on a Mac whose
 * launchd-run DigbyAgent daemon held the Full Disk Access grant, because
 * macOS attributes the chat.db access check to the responsible process —
 * the launching shell's Terminal.app — not to the daemon. The doctor
 * command therefore ASKS THE DAEMON (over the agent-control socket) to
 * evaluate every verdict in ITS TCC context, and only when the daemon is
 * unreachable does it print a clearly-labelled CLI-context report with a
 * loud warning that a terminal shell can read denied while the daemon is
 * granted.
 *
 * The output shape is STABLE: a future app card and a backend attestation
 * consume `digby-agent doctor --json`. Additive fields only.
 *
 * NON-REQUESTING RULE (30787bc4): every grant fact gathered here comes from
 * the TTL-cached computePermissionStatus(false) preflight class, file
 * reads, and the latches — a status/doctor path must NEVER fire a TCC
 * prompt. The one exception is documented where it lives (the backoff-
 * gated Screen Recording probe inside computePermissionStatus, shared with
 * the poll loop).
 *
 * Module placement note (c3c85c5b, import-cycle check): calendarConsentSnapshot
 * lives HERE, not in calendar-consent.ts — calendar.ts imports
 * calendar-consent.ts, so calendar-consent → calendar would be a module-init
 * cycle. doctor.ts is a leaf (calendar/calendar-consent/computer/permissions
 * import nothing from it), so it may import both sides.
 */

import { execFile } from 'child_process';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { AGENT_VERSION } from './config';
import { checkAccess } from './chatdb';
import { readConsentEpisode } from './calendar-consent';
import { calendarAuthStatus } from './calendar';
import { lastAutomationDenial } from './computer';
import {
  computePermissionStatus,
  helperDisplayName,
  PANE_LABELS,
  PANE_URLS,
  paneTitleFor,
  openPaneWithFallback,
  PermissionPane,
  PermissionStatus,
} from './permissions';
import { askAgentControl } from './agent-control';

// ── execFile seam (tests; the DYG_FAKE_OSALOG precedent, injected form) ──────
// collectDaemonDoctorSnapshot / sw_vers / the TCC.db query must be
// Linux-pure-testable, so the executor is swappable and resets the caches.

type ExecFileLike = typeof execFile;
let doctorExecFile: ExecFileLike = execFile;

/** Swap the executor used by doctor's own subprocess calls (sw_vers,
 *  sqlite3) and reset the module-scope sw_vers cache. Tests only. */
export function __setDoctorExecFileForTests(fn: ExecFileLike | null): void {
  doctorExecFile = fn ?? execFile;
  macosVersionCache = null;
  macosVersionResolved = false;
}

interface ExecOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
  message?: string;
}

function execFileP(cmd: string, args: string[], timeoutMs = 5000): Promise<ExecOutcome> {
  return new Promise((resolvePromise) => {
    try {
      doctorExecFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
        resolvePromise({ ok: !err, stdout: stdout || '', stderr: stderr || '', message: err?.message });
      });
    } catch (e: unknown) {
      resolvePromise({ ok: false, stdout: '', stderr: '', message: e instanceof Error ? e.message : String(e) });
    }
  });
}

// ── Pure: macOS version parsing ─────────────────────────────────────────────

/**
 * The leading integer of `sw_vers -productVersion` output: '14.7.2' → 14,
 * '26.0' → 26. Whitespace (leading/trailing/newline) tolerated; anything
 * without a leading integer → null (never a guess — an unknown macOS must
 * not pick a pane-title era by accident).
 */
export function parseMacOSProductVersion(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  const m = /^\s*(\d+)/.exec(raw);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

let macosVersionCache: number | null = null;
let macosVersionResolved = false;

/** `sw_vers -productVersion` major, cached in module scope (a doctor call
 *  must not spawn it twice); any failure → null. */
async function getMacosVersion(): Promise<number | null> {
  if (macosVersionResolved) return macosVersionCache;
  const out = await execFileP('sw_vers', ['-productVersion']);
  macosVersionCache = out.ok ? parseMacOSProductVersion(out.stdout) : null;
  macosVersionResolved = true;
  return macosVersionCache;
}

// ── Pure: report assembly ───────────────────────────────────────────────────

/** The panes the doctor reports, in display order (5 TCC panes + automation). */
export const DOCTOR_PANES: readonly PermissionPane[] = [
  'accessibility',
  'screen-recording',
  'full-disk-access',
  'input-monitoring',
  'calendars',
  'automation',
];

export interface DoctorReportInput {
  source: 'daemon' | 'cli-context';
  agentVersion: string;
  daemon?: { pid: number; entry: string } | null;
  macosVersion: number | null;
  permissions: {
    'full-disk-access': boolean;
    accessibility: boolean;
    'screen-recording': boolean;
    'input-monitoring': boolean | null;
    'calendar-observed'?: boolean | undefined;
  };
  automationDeniedObserved: boolean;
  consentEpisode: unknown;
  tccRows: string[] | null;
  execPath: string;
}

export interface DoctorPermissionEntry {
  granted: boolean | null;
  probe: string;
  fixableByHumanOnly: true;
  paneTitle: string;
  paneUrl: string;
}

export interface DoctorReport {
  agentVersion: string;
  generatedAt: string;
  source: 'daemon' | 'cli-context';
  daemon: { pid: number; entry: string } | null;
  binary: { path: string; tccName: string };
  macosVersion: number | null;
  permissions: Record<PermissionPane, DoctorPermissionEntry>;
  /** Digby-named client rows from the FDA-protected TCC.db (daemon reports
   *  only, when fda is granted); null = not queried/unknown. */
  tccRows: string[] | null;
  /** The last calendar consent episode (calendar-consent.ts), or null. */
  consentEpisode: unknown;
  warnings: string[];
}

/**
 * PURE. Build the stable doctor report. One permissions entry per pane
 * (input-monitoring granted:null when unknown; calendars granted:null until
 * a real read latched a value) plus the `automation` entry derived from
 * automationDeniedObserved — never freshly probed, because a probe would
 * itself fire a TCC prompt (the 30787bc4 rule), so it reports only
 * OBSERVED outcomes: a latched denial reads false, no observation reads
 * null (unknown), never a fabricated grant.
 */
export function buildDoctorReport(input: DoctorReportInput): DoctorReport {
  const isDaemon = input.source === 'daemon';
  const entry = (pane: PermissionPane, granted: boolean | null, probe: string): DoctorPermissionEntry => ({
    granted,
    probe,
    fixableByHumanOnly: true,
    paneTitle: paneTitleFor(pane, input.macosVersion),
    paneUrl: PANE_URLS[pane],
  });
  const permissions: Record<PermissionPane, DoctorPermissionEntry> = {
    accessibility: entry(
      'accessibility',
      input.permissions.accessibility,
      'AXIsProcessTrusted preflight (non-requesting)',
    ),
    'screen-recording': entry(
      'screen-recording',
      input.permissions['screen-recording'],
      'CGPreflightScreenCaptureAccess + capture-truth latch (non-requesting, never probes on poll)',
    ),
    'full-disk-access': entry(
      'full-disk-access',
      input.permissions['full-disk-access'],
      isDaemon
        ? 'chat.db open inside the daemon process'
        : "chat.db open inside this CLI process (the launching shell's TCC context)",
    ),
    'input-monitoring': entry(
      'input-monitoring',
      input.permissions['input-monitoring'] ?? null,
      'CGPreflightListenEventAccess (non-requesting)',
    ),
    calendars: entry(
      'calendars',
      input.permissions['calendar-observed'] === undefined ? null : input.permissions['calendar-observed'],
      'calendar read latch — real EventKit read outcomes (never probed)',
    ),
    automation: entry(
      'automation',
      input.automationDeniedObserved ? false : null,
      'observed automation attempts (never freshly probed — a probe would fire a TCC prompt)',
    ),
  };
  return {
    agentVersion: input.agentVersion,
    generatedAt: new Date().toISOString(),
    source: input.source,
    daemon: input.daemon ?? null,
    binary: { path: input.execPath, tccName: helperDisplayName(input.execPath) },
    macosVersion: input.macosVersion,
    permissions,
    tccRows: input.tccRows,
    consentEpisode: input.consentEpisode,
    warnings: isDaemon ? [] : [DAEMON_DOWN_WARNING],
  };
}

// ── Shared daemon-start hint (CLI cases + the cli-context warning) ──────────

/** The launchctl line that restarts the agent daemon. The label is REAL —
 *  install.sh's `LABEL=` (com.digby.agent), never a guess. */
export function daemonStartHint(): string {
  return 'Start the daemon: launchctl kickstart -k gui/$(id -u)/com.digby.agent (or reboot), then re-run.';
}

/** The loud warning a cli-context report carries (c3c85c5b). */
export const DAEMON_DOWN_WARNING: string =
  "⚠ daemon not reachable — these verdicts are the CLI process's own TCC context, NOT the daemon's. " +
  'A terminal shell can read denied while the launchd-run DigbyAgent daemon is granted. ' +
  daemonStartHint();

// ── Daemon-side snapshot ────────────────────────────────────────────────────

/**
 * The TCC.db rows naming Digby clients — ONLY readable with Full Disk
 * Access (the DB itself is FDA-protected), so ONLY the daemon queries it
 * and only when its own fda verdict is granted. Best-effort: any failure →
 * null. The DB content is never logged anywhere else.
 */
async function queryTccRows(): Promise<string[] | null> {
  const tccDb = join(homedir(), 'Library', 'Application Support', 'com.apple.TCC', 'TCC.db');
  const out = await execFileP(
    '/usr/bin/sqlite3',
    [tccDb, "SELECT DISTINCT client FROM access WHERE client LIKE '%digby%';"],
    5000,
  );
  if (!out.ok) return null;
  try {
    const rows = out.stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    return rows;
  } catch {
    return null;
  }
}

function permissionsFromStatus(ps: PermissionStatus | null, fallbackFda: boolean): DoctorReportInput['permissions'] {
  return {
    'full-disk-access': ps?.fda ?? fallbackFda,
    accessibility: ps?.ax ?? false,
    'screen-recording': ps?.sr ?? false,
    'input-monitoring': ps?.inputMonitoring ?? null,
    ...(ps?.calendar !== undefined ? { 'calendar-observed': ps.calendar } : {}),
  };
}

/**
 * The daemon-side snapshot (served over the control socket as op 'doctor').
 * NON-REQUESTING: computePermissionStatus(false) is the TTL-cached status
 * class the poll loop itself uses; readConsentEpisode is a file read;
 * lastAutomationDenial is a latch. The TCC.db query is a read-only sqlite
 * SELECT under the grant the daemon already holds.
 */
export async function collectDaemonDoctorSnapshot(): Promise<DoctorReport> {
  const ps = await computePermissionStatus(false).catch(() => null);
  const access = checkAccess();
  const fda = ps?.fda ?? access.ok;
  const tccRows = fda ? await queryTccRows() : null;
  return buildDoctorReport({
    source: 'daemon',
    agentVersion: AGENT_VERSION,
    daemon: { pid: process.pid, entry: resolve(__dirname, 'index.js') },
    macosVersion: await getMacosVersion(),
    permissions: permissionsFromStatus(ps, access.ok),
    automationDeniedObserved: lastAutomationDenial(),
    consentEpisode: readConsentEpisode(),
    tccRows,
    execPath: process.execPath,
  });
}

/**
 * The cli-context fallback (daemon unreachable): every verdict evaluated in
 * THIS process's TCC context — which is the launching shell's Terminal,
 * not the daemon's — and labelled with the loud warning. Degrades honestly
 * on any OS (a failed probe reads false/unknown, never a guess).
 */
export async function buildCliContextReport(): Promise<DoctorReport> {
  const ps = await computePermissionStatus(false).catch(() => null);
  const access = checkAccess();
  return buildDoctorReport({
    source: 'cli-context',
    agentVersion: AGENT_VERSION,
    daemon: null,
    macosVersion: await getMacosVersion(),
    permissions: permissionsFromStatus(ps, access.ok),
    automationDeniedObserved: lastAutomationDenial(),
    consentEpisode: readConsentEpisode(),
    tccRows: null,
    execPath: process.execPath,
  });
}

// ── Pure: the fda-check exit-code contract (51d8dbe0 codes + c3c85c5b code 4) ─

export interface FdaCheckVerdictInput {
  /** `probeFailed` (review round 2 m2): the daemon ANSWERED but its op
   *  errored — an UNKNOWN, never a denial; set by index.ts's fda-check when
   *  the control-socket ENVELOPE itself reports an op error. */
  daemon: { ok: boolean; error?: string; pid?: number; probeFailed?: boolean } | null;
  shell: { ok: boolean; error?: string };
  /** The control socket path, quoted in the UNVERIFIED label. */
  sockPath?: string;
}

export interface FdaCheckVerdict {
  label: string;
  exitCode: number;
}

/**
 * PURE — pinned by the test suite so the installer's case-distinction and
 * every CLI arm share one contract:
 *   0  FDA_OK              — the daemon answered granted (or, pre-c3c85c5b
 *                            semantics preserved, the shell itself reads OK)
 *   3  FDA_MISSING         — the DAEMON answered denied (authoritative:
 *                            TCC attributes the probe to the responsible
 *                            process, so only the daemon's own open counts)
 *   4  FDA_UNVERIFIED      — the verdict could NOT be established: the
 *                            daemon was unreachable, or (review round 2
 *                            m2) it was REACHABLE but its chat.db probe
 *                            errored — a failed probe is not a verified
 *                            denial, exactly like a shell denial, so it
 *                            must never be reported as a verified MISSING.
 */
export function fdaCheckVerdict(input: FdaCheckVerdictInput): FdaCheckVerdict {
  if (input.daemon) {
    if (input.daemon.ok) return { label: 'FDA_OK', exitCode: 0 };
    if (input.daemon.probeFailed) {
      // Review round 2 (m2): the daemon is REACHABLE but its probe ERRORED.
      // That is an UNKNOWN, not a denial — labeling it authoritative
      // FDA_MISSING made install.sh walk the add-the-file dance over a
      // failed probe, the exact mistake exit 4 exists to prevent. Wording
      // mirrors status()'s honest reachable-but-errored line.
      const at = input.sockPath ? ` at ${input.sockPath}` : '';
      return {
        label:
          `FDA_UNVERIFIED: the daemon is reachable${at} but its chat.db probe failed: ` +
          `${input.daemon.error || 'unknown'} (not authoritative — a failed probe is not a verified denial)`,
        exitCode: 4,
      };
    }
    const pid =
      typeof input.daemon.pid === 'number'
        ? ` (daemon pid ${input.daemon.pid} — authoritative)`
        : ' (daemon — authoritative)';
    return { label: `FDA_MISSING: ${input.daemon.error || 'unknown'}${pid}`, exitCode: 3 };
  }
  if (input.shell.ok) return { label: 'FDA_OK', exitCode: 0 };
  const at = input.sockPath ? ` at ${input.sockPath}` : '';
  return {
    label:
      `FDA_UNVERIFIED: agent daemon not reachable${at}; this shell's TCC context reads denied, ` +
      "which does NOT prove the daemon's grant is missing",
    exitCode: 4,
  };
}

// ── Shared calendar-consent snapshot ────────────────────────────────────────

export interface CalendarConsentSnapshot {
  consent: unknown;
  readable: boolean | null;
  client: string;
}

/**
 * The one calendar-consent status shape, shared by the backend-RPC dispatch
 * (execute()'s 'calendar_consent_status' case) and the control-socket op of
 * the same name so the two surfaces can never drift (c3c85c5b observation
 * 2: docs named `calendar_consent_status` for weeks while the CLI fell
 * through to the usage banner — the command only existed in the RPC
 * dispatch). NON-REQUESTING: a file read + the authorization-status probe.
 */
export async function calendarConsentSnapshot(): Promise<CalendarConsentSnapshot> {
  const episode = readConsentEpisode();
  const grantedNow = await calendarAuthStatus();
  return {
    consent: episode,
    // true = readable now, false = not readable, null = unknown (the status
    // probe itself failed — never reported as a denial).
    readable: grantedNow,
    client: process.execPath || 'unknown',
  };
}

// ── Rendering ───────────────────────────────────────────────────────────────

/**
 * Review round 2 (M2): a reachable daemon answered a report that is NOT a
 * DoctorReport — version skew, or a same-user process answering on the
 * socket path. renderDoctorReport dereferences nested fields unguarded
 * (report.binary.path), so trusting any object crashed the CLI with a raw
 * TypeError. The minimal shape every report MUST carry before the wire's
 * answer is accepted:
 */
export function isDoctorReportShape(v: unknown): v is DoctorReport {
  if (!v || typeof v !== 'object') return false;
  const r = v as Partial<DoctorReport>;
  return (
    (r.source === 'daemon' || r.source === 'cli-context') &&
    typeof r.agentVersion === 'string' &&
    !!r.binary &&
    typeof r.binary === 'object' &&
    typeof r.binary.path === 'string' &&
    typeof r.binary.tccName === 'string' &&
    !!r.permissions &&
    typeof r.permissions === 'object' &&
    Array.isArray(r.warnings)
  );
}

/**
 * The human output: header naming the source (and the daemon pid/version
 * when daemon), one block per permission with ✓ granted / ✗ MISSING /
 * ? unknown, the version-keyed pane title, the probe, and the
 * `digby-agent doctor --open <pane-id>` fix hint; the loud daemon-down
 * warning last for cli-context reports.
 */
export function renderDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  const src =
    report.source === 'daemon' && report.daemon
      ? `daemon (pid ${report.daemon.pid}, v${report.agentVersion})`
      : report.source;
  lines.push(`Digby agent doctor — v${report.agentVersion} (source: ${src})`);
  lines.push(`macOS: ${report.macosVersion === null ? 'unknown' : report.macosVersion}`);
  lines.push(`binary: ${report.binary.path} (TCC name: ${report.binary.tccName})`);
  lines.push('');
  lines.push("Permissions (evaluated in the source process's TCC context):");
  for (const pane of DOCTOR_PANES) {
    const e = report.permissions[pane];
    if (!e) continue;
    const mark = e.granted === true ? '✓ granted' : e.granted === false ? '✗ MISSING' : '? unknown';
    lines.push(`  ${mark}  ${e.paneTitle}`);
    lines.push(`     probe: ${e.probe}`);
    lines.push(`     fix (human only): digby-agent doctor --open ${pane}`);
  }
  if (report.tccRows) {
    lines.push('');
    lines.push(`TCC.db rows mentioning digby (${report.tccRows.length}):`);
    for (const row of report.tccRows) lines.push(`  ${row}`);
  }
  if (report.consentEpisode) {
    lines.push('');
    lines.push(`last calendar consent episode: ${JSON.stringify(report.consentEpisode)}`);
  }
  for (const w of report.warnings) {
    lines.push('');
    lines.push(w);
  }
  return lines.join('\n');
}

// ── The CLI ─────────────────────────────────────────────────────────────────

/** Resolve a --open argument by pane id OR label, case-insensitive. Both the
 *  base label and the macOS-15+ title are accepted for screen-recording. */
export function resolveDoctorPane(wanted: string): PermissionPane | null {
  const w = (wanted || '').trim().toLowerCase();
  if (!w) return null;
  for (const pane of DOCTOR_PANES) {
    if (pane.toLowerCase() === w) return pane;
  }
  for (const pane of DOCTOR_PANES) {
    if (PANE_LABELS[pane].toLowerCase() === w) return pane;
    if (paneTitleFor(pane, 15).toLowerCase() === w) return pane;
  }
  return null;
}

/**
 * `digby-agent doctor [--json] [--open <pane>]`.
 *   default   → ask the daemon (op 'doctor'); unreachable → cli-context
 *               report with the loud warning.
 *   --json    → the stable report object, exit 0 (exit 1 only when no
 *               report could be built at all).
 *   --open    → resolve pane by id OR label; unknown → usage error listing
 *               valid ids, exit 2. Prints the pane title, opens it via the
 *               never-silent fallback chain, prints every attempt and the
 *               final method HONESTLY; exit 0 when opened, 1 when not.
 */
export async function doctorCli(args: string[]): Promise<void> {
  const openIdx = args.indexOf('--open');
  if (openIdx !== -1) {
    const wanted = args[openIdx + 1] || '';
    const pane = resolveDoctorPane(wanted);
    if (!pane) {
      console.error('Usage: digby-agent doctor --open <pane>   (pane id or its System Settings label)');
      console.error(`Valid pane ids: ${DOCTOR_PANES.join(', ')}`);
      process.exit(2);
    }
    const title = paneTitleFor(pane, await getMacosVersion());
    console.log(`Opening ${title}…`);
    const r = await openPaneWithFallback(pane);
    for (const attempt of r.attempts) console.log(`  ${attempt}`);
    if (r.opened) {
      console.log(`✓ pane opened (method: ${r.method})`);
      process.exit(0);
    }
    console.error(`✗ could not open the pane (method: ${r.method}) — open System Settings → Privacy & Security by hand`);
    process.exit(1);
  }

  const json = args.includes('--json');
  const unknown = args.filter((a) => a.startsWith('--') && a !== '--json');
  if (unknown.length > 0) {
    console.error(`Unknown option: ${unknown.join(' ')} (valid: --json, --open <pane>)`);
    process.exit(2);
  }

  let report: DoctorReport | null = null;
  let daemonMalformed = false;
  try {
    const daemon = await askAgentControl('doctor');
    if (daemon && daemon.ok === true && daemon.result && typeof daemon.result === 'object') {
      if (isDoctorReportShape(daemon.result)) {
        report = daemon.result;
      } else {
        // Review round 2 (M2): the daemon ANSWERED — but not with a report
        // (version skew, or another same-user process on the socket path).
        // Never render garbage: fall back to this process's context and say
        // exactly that in the report's own warnings.
        daemonMalformed = true;
      }
    }
    if (!report) report = await buildCliContextReport();
    if (daemonMalformed) {
      report.warnings = [
        ...report.warnings,
        "⚠️  the daemon answered a MALFORMED doctor report (version skew, or another process on the socket path?) — this report is the CLI process's own context, not the daemon's",
      ];
    }
  } catch (e: unknown) {
    console.error(`could not build a doctor report: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return; // exit 0
  }
  try {
    console.log(renderDoctorReport(report));
  } catch {
    // Review round 2 (M2), belt-and-braces: a report that passed the shape
    // check but still breaks the renderer prints as JSON — the CLI never
    // crashes on a report it was handed.
    console.log(JSON.stringify(report, null, 2));
  }
}
