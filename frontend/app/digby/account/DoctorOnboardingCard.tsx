'use client';

/**
 * Doctor-driven onboarding card (todo 48c8797b, deferred from c3c85c5b) —
 * Account → Integrations → Connect your Mac, inside the Digby Mac app.
 *
 * WHY: the agent's `digby-agent doctor --json` is the authoritative permission
 * self-report (ticket c3c85c5b). It reads each macOS permission from the
 * context macOS actually attributes the probe to, and it stamps every
 * permission `fixableByHumanOnly: true` — no app can grant itself
 * Accessibility, Full Disk Access, Screen Recording… . This card shows that
 * report as a checklist: which steps are left, and that each of them is the
 * person's to do. That includes the Full Disk Access "+" step, which macOS may
 * make the person unlock with Touch ID (imessage-agent/install.sh, the FDA walk).
 *
 * CONTRACT DISCIPLINE: every fact on the card is a field the report really
 * emits (imessage-agent/src/doctor.ts — DoctorReport). Nothing here invents a
 * pane, a System Settings path or a verdict: a step's title is the report's
 * `paneTitle`, its state is the report's `granted`, the human-only mark is the
 * report's `fixableByHumanOnly`, and the warnings are its `warnings` verbatim.
 * A newer agent may add fields or panes; they are shown where the report puts
 * them. imessage-agent/test/doctor-app-card.48c8797b.test.mjs pins the test
 * fixtures to the real builder.
 *
 * BRIDGE (macos-app/Sources/Digby/main.swift, `case "doctor"`): the app runs
 * its bundled agent — it never evaluates or grants a permission itself.
 *   { type: 'doctor', event: 'status' }          → doctor --json
 *       replies `digby:doctor-report` { ok, report | error }
 *   { type: 'doctor', event: 'openPane', pane }  → doctor --open <pane>
 *       replies `digby:doctor-pane` { ok, pane, detail }
 *   { type: 'doctor', event: 'revealHelper', path } → the helper file in Finder
 *       replies `digby:doctor-reveal` { ok } | { ok: false, error }
 *     The reply names no ask, so the card asks for one reveal at a time and a
 *     reply answers that ask; a reply with no ask waiting is ignored. An ask
 *     is the person’s and outlives a re-check until the app answers it.
 *
 * FRESHNESS (todo 107bdb28): a report is a snapshot the agent stamps with
 * `generatedAt`. The card says when it was taken and, once it is older than
 * DOCTOR_REPORT_STALE_AFTER_MS, says it is old — a report left on screen never
 * reads as the Mac's current state, whichever way the system clock moves. A
 * refused, failed or unanswered Finder reveal is stated, not dropped.
 */

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** Native → web: the reply to a `status` request. */
export const DOCTOR_REPORT_EVENT = 'digby:doctor-report';
/** Native → web: the reply to an `openPane` request. */
export const DOCTOR_PANE_EVENT = 'digby:doctor-pane';
/** Native → web: the reply to a `revealHelper` request — `{ ok }`, or
 *  `{ ok: false, error }` when the app refused the path or the file is missing. */
export const DOCTOR_REVEAL_EVENT = 'digby:doctor-reveal';
/** Said when a reveal fails and the app gives no reason, cannot be asked, or does not answer. */
const REVEAL_FAILED_TEXT = 'The helper file could not be shown in Finder.';

export type DoctorStepStatus = 'granted' | 'missing' | 'unknown';

export interface DoctorStep {
  /** The report's `permissions` key — also the id `doctor --open <pane>` takes. */
  pane: string;
  /** `paneTitle` */
  title: string;
  /** `probe` — how the agent read this permission. */
  probe: string;
  /** `granted`: true → granted, false → missing, null → unknown. */
  status: DoctorStepStatus;
  /** `fixableByHumanOnly` — the person at the Mac must allow it. */
  humanOnly: boolean;
  /** `paneUrl` */
  paneUrl: string;
  /** What the person does for this step. Static copy keyed by the pane id. */
  hint: string;
}

export interface DoctorCardModel {
  agentVersion: string;
  /** `generatedAt` — when the agent took the report, as epoch milliseconds;
   *  null when the report carries no readable time. */
  takenAt: number | null;
  /** `source`: 'daemon' = the running agent's own verdicts; 'cli-context' = a
   *  report read in a process macOS does not hold the grants for (the agent
   *  was not reachable), so nothing in it is verified. */
  source: 'daemon' | 'cli-context';
  /** `binary.tccName` — the name System Settings lists the helper under. */
  helperName: string;
  /** `binary.path` — where the helper file is; the FDA step needs the file. */
  helperPath: string;
  /** Every permission the report carries, in the report's own order. */
  steps: DoctorStep[];
  /** The steps that are not granted: missing or unknown. */
  remaining: DoctorStep[];
  /** `warnings`, verbatim. */
  warnings: string[];
}

export const DOCTOR_STATUS_LABEL: Record<DoctorStepStatus, string> = {
  granted: '✓ granted',
  missing: '✗ missing',
  unknown: '? not checked yet',
};

/** What the person does for a step that is not granted. The Full Disk Access
 *  wording follows the agent installer's own FDA walk (imessage-agent/install.sh:
 *  "Click the + button (you may need to unlock with Touch ID / password)") — the
 *  one step macOS gates behind a Touch ID / password unlock. */
export function doctorStepHint(pane: string, status: DoctorStepStatus, helperName: string): string {
  if (status === 'granted') return '';
  if (pane === 'full-disk-access') {
    return `No prompt appears for this one. Click the + button (you may need to unlock with Touch ID or your password), then add the file named “${helperName}” and turn its switch on.`;
  }
  if (rowAppearsAfterFirstUse(pane)) {
    return 'This row appears in System Settings only after macOS has asked for it once. Nothing to do until then.';
  }
  if (status === 'missing') return `Turn on the switch for “${helperName}”.`;
  return 'Not checked yet — this Mac has no answer for it. You can allow it now, or wait until Digby reports it missing.';
}

/** How sure a step is, from the report's own `source`: only the daemon's
 *  verdicts are the agent's. A cli-context report was read in another
 *  process's TCC context, so its verdicts are not verified (imessage-agent
 *  src/doctor.ts: "these verdicts are the CLI process's own TCC context, NOT
 *  the daemon's"). */
export function doctorVerdictsVerified(model: DoctorCardModel): boolean {
  return model.source === 'daemon';
}

/** The label shown when the report's verdicts are not verified: the step reads
 *  as not allowed, which this report cannot confirm. */
export const UNVERIFIED_STATUS_LABEL: Record<DoctorStepStatus, string> = {
  granted: '✓ allowed',
  missing: '? reads not allowed',
  unknown: '? not checked yet',
};

/** A step whose helper file the app can reveal in Finder — the FDA step is
 *  the one where the person must add the file itself. */
function canRevealInFinder(pane: string): boolean {
  return pane === 'full-disk-access';
}

/** The two places the agent's helper really lives, both from the source:
 *  the .app bundle (build-app.sh copies the node runtime to
 *  Contents/Resources/imessage-agent/DigbyHelper) and a tarball install
 *  (install.sh: ~/Library/Application Support/Digby/bin/DigbyAgent). The
 *  report names the one that holds the grant — its `binary.path` is the
 *  running agent's own executable. */
export const BUNDLED_HELPER_SUFFIX = '/Contents/Resources/imessage-agent/DigbyHelper';
export const INSTALLED_HELPER_PATH = 'Library/Application Support/Digby/bin/DigbyAgent';

/**
 * PURE. True when the path the report names is a helper this card may ask the
 * app to reveal. Anything else (a dev checkout's `node`, a bare `execPath`
 * such as `node`, a path with `..`) gets no button: revealing a file the
 * person was not told to add would send them to the wrong binary.
 */
export function canRevealHelperAt(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) return false;
  if (path.includes('\0') || path.split('/').includes('..')) return false;
  // The bundled helper: inside a `.app` bundle, at the exact bundled location.
  // The native side then compares against the app's OWN bundle path, so only
  // this app's helper is ever revealed.
  if (path.endsWith(BUNDLED_HELPER_SUFFIX) && path.endsWith(`.app${BUNDLED_HELPER_SUFFIX}`)) return true;
  return path === `/${INSTALLED_HELPER_PATH}` || path.endsWith(`/${INSTALLED_HELPER_PATH}`);
}

/** True for a pane whose row in System Settings only appears after macOS has
 *  already asked once for it (the agent's own guidance: Automation's
 *  per-target row appears only after a denied Apple Event — permissions.ts,
 *  the missing-permission copy). */
function rowAppearsAfterFirstUse(pane: string): boolean {
  return pane === 'automation';
}

/** Past this age the card says the report is old. Long enough that a person
 *  working through the steps is not told their checklist is out of date as
 *  they go; short enough that a report from before a break is not presented
 *  as the Mac's current state. */
export const DOCTOR_REPORT_STALE_AFTER_MS = 15 * 60_000;

/** While a report with a check time is on screen, current or old, the clock is
 *  re-read at least this often. The system clock itself can move while the page
 *  is open, and a report must not stay current — or stay called old — because
 *  of it. */
export const DOCTOR_CLOCK_RECHECK_MS = 60_000;

export interface DoctorReportTiming {
  /** Epoch milliseconds; null when the report does not say when it was taken. */
  takenAt: number | null;
  /** `now - takenAt`, never negative; null when the time is unknown. */
  ageMs: number | null;
  /** True once the report is older than DOCTOR_REPORT_STALE_AFTER_MS. A report
   *  with no time is never called old — the card says it has no time instead. */
  stale: boolean;
}

/** PURE. How old the report is at `now`. */
export function doctorReportTiming(takenAt: number | null, now: number): DoctorReportTiming {
  if (takenAt === null) return { takenAt: null, ageMs: null, stale: false };
  const ageMs = Math.max(0, now - takenAt);
  return { takenAt, ageMs, stale: ageMs > DOCTOR_REPORT_STALE_AFTER_MS };
}

/** PURE. How long to wait before reading the clock again for a report taken
 *  at `takenAt`: one second past the age bound when that is within a minute,
 *  otherwise DOCTOR_CLOCK_RECHECK_MS. The same once the report is old — the
 *  system clock can be set back while the page stays open, and the report is
 *  then current again and has to be aged once more from the new clock. */
export function doctorClockRecheckDelay(takenAt: number, nowMs: number): number {
  const left = takenAt + DOCTOR_REPORT_STALE_AFTER_MS - nowMs;
  const withinAMinute = left >= 0 && left <= DOCTOR_CLOCK_RECHECK_MS;
  return withinAMinute ? left + 1_000 : DOCTOR_CLOCK_RECHECK_MS;
}

/** `12:31 PM` on the person's own clock. */
const CLOCK_FORMAT = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
/** `Dec 9, 4:10 PM` — for a report that is not from today. */
const CLOCK_WITH_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** PURE. When the report was taken, as the card prints it: the time alone for
 *  a report from today, with its date for one from another day, so a day-old
 *  report never reads as today's. */
export function doctorClockLabel(takenAt: number, now: number): string {
  const sameDay = new Date(takenAt).toDateString() === new Date(now).toDateString();
  return (sameDay ? CLOCK_FORMAT : CLOCK_WITH_DATE_FORMAT).format(takenAt);
}

/** A report time the card can age: a date and at least its hour and minute. */
const REPORT_TIME_OF_DAY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

interface RawEntry {
  granted?: unknown;
  probe?: unknown;
  fixableByHumanOnly?: unknown;
  paneTitle?: unknown;
  paneUrl?: unknown;
}

/**
 * PURE. Turns a `digby-agent doctor --json` report into the card's model.
 * Returns null when the value is not a report the card can read in full — the
 * card then says so instead of drawing a half-understood checklist.
 */
export function buildDoctorCardModel(report: unknown): DoctorCardModel | null {
  if (!report || typeof report !== 'object') return null;
  const r = report as {
    agentVersion?: unknown;
    generatedAt?: unknown;
    source?: unknown;
    binary?: { path?: unknown; tccName?: unknown } | null;
    permissions?: unknown;
    warnings?: unknown;
  };
  // The same minimum the agent's own isDoctorReportShape asks of a report.
  if (r.source !== 'daemon' && r.source !== 'cli-context') return null;
  if (typeof r.agentVersion !== 'string') return null;
  if (!r.binary || typeof r.binary.path !== 'string' || typeof r.binary.tccName !== 'string') return null;
  if (!r.permissions || typeof r.permissions !== 'object') return null;
  if (!Array.isArray(r.warnings) || r.warnings.some((w) => typeof w !== 'string')) return null;

  const steps: DoctorStep[] = [];
  for (const [pane, raw] of Object.entries(r.permissions as Record<string, RawEntry>)) {
    if (!raw || typeof raw !== 'object') continue;
    if (raw.granted !== true && raw.granted !== false && raw.granted !== null && raw.granted !== undefined) continue;
    if (typeof raw.paneTitle !== 'string' || raw.paneTitle.length === 0) continue;
    const status: DoctorStepStatus = raw.granted === true ? 'granted' : raw.granted === false ? 'missing' : 'unknown';
    steps.push({
      pane,
      title: raw.paneTitle,
      probe: typeof raw.probe === 'string' ? raw.probe : '',
      status,
      // A permission is the person's to give unless the report says otherwise.
      humanOnly: raw.fixableByHumanOnly !== false,
      paneUrl: typeof raw.paneUrl === 'string' ? raw.paneUrl : '',
      hint: doctorStepHint(pane, status, r.binary.tccName),
    });
  }
  if (steps.length === 0) return null;
  // When the agent took the report. A report without a readable time is still
  // shown — the card then says it does not say when it was taken. The time has
  // to say its time of day: a bare date reads as UTC midnight, which prints as
  // the evening before in a western zone.
  const generatedAt =
    typeof r.generatedAt === 'string' && REPORT_TIME_OF_DAY.test(r.generatedAt) ? r.generatedAt : '';
  const generatedAtMs = Date.parse(generatedAt);
  return {
    agentVersion: r.agentVersion,
    takenAt: Number.isNaN(generatedAtMs) ? null : generatedAtMs,
    source: r.source,
    helperName: r.binary.tccName,
    helperPath: r.binary.path,
    steps,
    remaining: steps.filter((s) => s.status !== 'granted'),
    warnings: r.warnings,
  };
}

interface DigbyDesktopWindow {
  __digbyDesktop?: { canDoctorCard?: boolean };
  webkit?: { messageHandlers?: { digby?: { postMessage?: (msg: unknown) => void } } };
}

type DoctorBridgeMessage =
  | { type: 'doctor'; event: 'status' }
  | { type: 'doctor'; event: 'openPane'; pane: string }
  | { type: 'doctor'; event: 'revealHelper'; path: string };

/** True only inside a Mac app build that answers the doctor bridge. */
export function desktopShellCanDoctorCard(w?: unknown): boolean {
  const host = (w ?? (typeof window === 'undefined' ? {} : window)) as DigbyDesktopWindow;
  const d = host?.__digbyDesktop;
  return Boolean(d && d.canDoctorCard === true);
}

export function doctorBridgePost(w?: unknown): ((msg: DoctorBridgeMessage) => void) | null {
  const host = (w ?? (typeof window === 'undefined' ? {} : window)) as DigbyDesktopWindow;
  const post = host?.webkit?.messageHandlers?.digby?.postMessage;
  return typeof post === 'function' ? (msg) => post(msg) : null;
}

/** The app answers in a few seconds; past this the card stops waiting. */
export const DOCTOR_TIMEOUT_MS = 30_000;

type DoctorCardState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  /** A re-check is in flight and the report before it stays on screen. */
  | { kind: 'checking'; model: DoctorCardModel }
  | { kind: 'ready'; model: DoctorCardModel }
  | { kind: 'error'; message: string };

interface DoctorChecklistProps {
  model: DoctorCardModel;
  /** A re-check or a pane open is in flight. */
  busy?: boolean;
  openingPane?: string | null;
  /** The last `doctor --open` failed. */
  paneError?: string | null;
  /** The last Finder reveal failed — shown on the step that asked for it. */
  revealError?: string | null;
  /** A Finder reveal has been asked for and the app has not answered yet. */
  revealing?: boolean;
  /** The clock the report's age is read against. */
  now?: number;
  onRefresh: () => void;
  onOpenPane: (pane: string) => void;
  /** Ask the Mac app to reveal the helper file in Finder (the FDA step). */
  onRevealHelper?: () => void;
}

function statusDot(status: DoctorStepStatus): string {
  return `inline-block size-1.5 flex-shrink-0 rounded-full ${
    status === 'granted' ? 'bg-success-accent' : status === 'missing' ? 'bg-destructive' : 'bg-muted-foreground/50'
  }`;
}

const STATUS_CLASS: Record<DoctorStepStatus, string> = {
  granted: 'text-success-accent',
  missing: 'text-destructive',
  unknown: 'text-muted-foreground',
};

/**
 * PURE checklist (the MacPermissionsSection idiom in IMessageCard): every
 * permission the report carries is a row, in the report's order. Each row is a
 * TCC-grant step and is marked human-only; a row that is not granted says what
 * the person does and offers the report's own System Settings pane.
 */
export function DoctorChecklist({
  model,
  busy = false,
  openingPane = null,
  paneError = null,
  revealError = null,
  revealing = false,
  now = Date.now(),
  onRefresh,
  onOpenPane,
  onRevealHelper,
}: DoctorChecklistProps) {
  const left = model.remaining.length;
  const verified = doctorVerdictsVerified(model);
  const timing = doctorReportTiming(model.takenAt, now);
  return (
    <div className="space-y-2 rounded-md border bg-muted/30 p-2.5" data-testid="doctor-card" data-verified={verified ? 'true' : 'false'}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] font-medium">Permissions on this Mac</p>
        <Button variant="ghost" size="sm" className="h-6 px-2 text-[10px]" onClick={onRefresh} disabled={busy}>
          {busy ? 'Checking…' : 'Check again'}
        </Button>
      </div>
      {/* The report's own warnings come first, above the steps: a daemon-less
          report says in its own words that its verdicts are not the agent's. */}
      {model.warnings.length > 0 && (
        <div className="space-y-1 rounded border p-1.5" data-testid="doctor-card-warnings">
          {model.warnings.map((w) => (
            <p key={w} className="break-words text-[10px] text-muted-foreground">
              {w}
            </p>
          ))}
        </div>
      )}
      <p className="text-[10px] text-muted-foreground">
        From the Digby agent&apos;s own permission check (agent v{model.agentVersion}).{' '}
        {left === 0
          ? 'Every permission is allowed.'
          : verified
            ? `${left} of ${model.steps.length} still ${left === 1 ? 'needs' : 'need'} you. `
            : `${left} of ${model.steps.length} ${left === 1 ? 'reads' : 'read'} as not allowed, but that is not verified. `}
        macOS lets only you allow a permission — Digby can&apos;t grant any of these for you.
      </p>
      {/* WHEN the report was taken: the checklist is that moment's state of the
          Mac, and says so once the report is old. */}
      <p
        className={cn('text-[10px]', timing.stale ? 'font-medium text-warning' : 'text-muted-foreground')}
        data-testid="doctor-card-taken"
        aria-live="polite"
        data-stale={timing.takenAt === null ? 'unknown' : timing.stale ? 'true' : 'false'}
      >
        {timing.takenAt === null ? (
          'This report does not include a readable check time.'
        ) : (
          <>
            Checked{' '}
            <time dateTime={new Date(timing.takenAt).toISOString()}>{doctorClockLabel(timing.takenAt, now)}</time>
            {timing.stale
              ? ` — more than ${DOCTOR_REPORT_STALE_AFTER_MS / 60_000} minutes ago, so it may be out of date. Check again.`
              : '.'}
          </>
        )}
      </p>
      <div className="space-y-1.5" data-testid="doctor-card-steps">
        {model.steps.map((s) => (
          <div
            key={s.pane}
            className="rounded border bg-background/60 p-1.5"
            data-testid={`doctor-step-${s.pane}`}
            data-status={s.status}
            data-human-only={s.humanOnly ? 'true' : 'false'}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className={statusDot(s.status)} />
                <span className="truncate text-[11px]" title={s.probe || undefined}>
                  {s.title}
                </span>
              </span>
              <span className="flex flex-shrink-0 items-center gap-1.5">
                {s.status !== 'granted' && s.humanOnly && (
                  <span className="text-[9px] font-medium uppercase tracking-wide text-brand-accent">Only you</span>
                )}
                <span className={cn('text-[10px] font-medium', STATUS_CLASS[s.status])}>
                  {verified ? DOCTOR_STATUS_LABEL[s.status] : UNVERIFIED_STATUS_LABEL[s.status]}
                </span>
              </span>
            </div>
            {s.status !== 'granted' && (
              <div className="mt-1 flex items-start justify-between gap-2 pl-3">
                <p className="min-w-0 text-[10px] text-muted-foreground">{s.hint}</p>
                <span className="flex flex-shrink-0 items-center gap-1">
                  {canRevealInFinder(s.pane) && onRevealHelper && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-[10px]"
                      onClick={onRevealHelper}
                      disabled={revealing}
                      title="Show the helper file in Finder, so you can drag it into the list"
                    >
                      Show in Finder
                    </Button>
                  )}
                  {!rowAppearsAfterFirstUse(s.pane) && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 flex-shrink-0 px-2 text-[10px]"
                      onClick={() => onOpenPane(s.pane)}
                      disabled={Boolean(openingPane)}
                      title={s.paneUrl || undefined}
                    >
                      {openingPane === s.pane ? 'Opening…' : 'Open System Settings'}
                    </Button>
                  )}
                </span>
              </div>
            )}
            {/* A refused or failed Finder reveal is said where its button is. */}
            {s.status !== 'granted' && canRevealInFinder(s.pane) && revealError && (
              <p className="mt-1 pl-3 text-[10px] text-destructive" role="alert" data-testid="doctor-reveal-error">
                {revealError}
              </p>
            )}
          </div>
        ))}
      </div>
      <p className="text-[10px] text-muted-foreground">Permissions attach to the helper named “{model.helperName}”.</p>
      {paneError && (
        <p className="text-[10px] text-destructive" data-testid="doctor-pane-error">
          {paneError}
        </p>
      )}
    </div>
  );
}

/**
 * Stateful shell around the checklist. Asks the Mac app for the report when it
 * mounts, again on request, and opens a pane through the app on request.
 * Renders nothing outside a Mac app build that answers the doctor bridge.
 */
export function DoctorOnboardingCard() {
  const [state, setState] = useState<DoctorCardState>({ kind: 'loading' });
  const [paneError, setPaneError] = useState<string | null>(null);
  const [revealError, setRevealError] = useState<string | null>(null);
  // A Finder reveal has been asked for and the app has not answered yet.
  const [revealing, setRevealing] = useState(false);
  const [openingPane, setOpeningPane] = useState<string | null>(null);
  // The clock the report's age is read against. It moves when a report arrives
  // and whenever the timer below reads the clock again — at least once a minute
  // while a report with a check time is on screen.
  const [now, setNow] = useState(() => Date.now());
  // Bumped by “Check again”: the effect below re-requests the report.
  const [attempt, setAttempt] = useState(0);
  // The bridge effect owns the Finder-reveal ask; the checklist's button
  // reaches it through here.
  const revealAsk = useRef<((path: string) => void) | null>(null);

  /** How long a pane open may stay in flight before the buttons un-disable. */
  const paneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopPaneTimer = () => {
    if (paneTimer.current) clearTimeout(paneTimer.current);
    paneTimer.current = null;
  };
  useEffect(() => stopPaneTimer, []);

  useEffect(() => {
    if (!desktopShellCanDoctorCard()) {
      setState({ kind: 'idle' });
      return;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stopWaiting = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const fail = (message: string) => {
      stopWaiting();
      if (!disposed) setState({ kind: 'error', message });
    };
    const request = () => {
      const post = doctorBridgePost();
      if (!post) return fail('The permission check is not available here.');
      // A re-check keeps the report before it on screen until the new one
      // arrives: the line that says when it was taken is not torn down and
      // rebuilt, so a screen reader hears its change as a change.
      setState((current) =>
        current.kind === 'ready' ? { kind: 'checking', model: current.model } : { kind: 'loading' },
      );
      try {
        post({ type: 'doctor', event: 'status' });
      } catch {
        return fail('The permission check could not be started. Try again.');
      }
      timer = setTimeout(() => fail('The permission check did not answer. Try again.'), DOCTOR_TIMEOUT_MS);
    };
    const onReport = (ev: Event) => {
      const d = (ev as CustomEvent).detail as { ok?: unknown; report?: unknown; error?: unknown } | null;
      if (!d || d.ok !== true) {
        return fail(typeof d?.error === 'string' ? d.error : 'The permission check failed. Try again.');
      }
      const model = buildDoctorCardModel(d.report);
      if (!model) return fail('The agent’s permission report could not be read.');
      stopWaiting();
      if (!disposed) {
        // A new report's age is read from the moment it arrived, and it
        // replaces the report any Finder error belonged to. A reveal still
        // waiting is not the report's: it keeps waiting for its own answer.
        setNow(Date.now());
        setRevealError(null);
        setState({ kind: 'ready', model });
      }
    };
    const onPane = (ev: Event) => {
      const d = (ev as CustomEvent).detail as { ok?: unknown; pane?: unknown; detail?: unknown } | null;
      stopPaneTimer();
      setOpeningPane((current) => (current === d?.pane ? null : current));
      if (!d || d.ok !== true) {
        // The CLI's own last line already says what to do (doctor.ts prints
        // “open System Settings → Privacy & Security by hand”); fall back only
        // when the app sent no reason.
        const own = typeof d?.detail === 'string' && d.detail.trim().length > 0 ? d.detail.trim() : '';
        setPaneError(
          own || 'System Settings could not be opened automatically — open System Settings → Privacy & Security by hand.',
        );
      }
    };
    window.addEventListener(DOCTOR_REPORT_EVENT, onReport);
    window.addEventListener(DOCTOR_PANE_EVENT, onPane);
    request();
    return () => {
      disposed = true;
      stopWaiting();
      window.removeEventListener(DOCTOR_REPORT_EVENT, onReport);
      window.removeEventListener(DOCTOR_PANE_EVENT, onPane);
    };
  }, [attempt]);

  // One Finder-reveal ask waits for the app's answer at a time. The app's
  // reply (`digby:doctor-reveal`, main.swift) names no ask — it answers each
  // bridge message on the main thread before the next — so a reply belongs to
  // the ask that is waiting. A reply with nothing waiting answers no request
  // this page made (one already answered or given up) and is ignored: it must
  // not become this step's error. The ask is the person's, not the report's:
  // it outlives a re-check, and only the card going away ends it unanswered.
  useEffect(() => {
    let disposed = false;
    let revealTimer: ReturnType<typeof setTimeout> | null = null;
    let revealWaiting = false;
    const stopRevealWait = () => {
      if (revealTimer) clearTimeout(revealTimer);
      revealTimer = null;
      if (!revealWaiting) return;
      revealWaiting = false;
      if (!disposed) setRevealing(false);
    };
    const onReveal = (ev: Event) => {
      if (!revealWaiting) return;
      stopRevealWait();
      // A refusal carries a reason of its own on both failure paths (main.swift,
      // the revealHelper case); the fallback is for a reply that gives none.
      const d = (ev as CustomEvent).detail as { ok?: unknown; error?: unknown } | null;
      const own = typeof d?.error === 'string' && d.error.trim().length > 0 ? d.error.trim() : '';
      setRevealError(!d || d.ok !== true ? own || REVEAL_FAILED_TEXT : null);
    };
    const askReveal = (path: string) => {
      // One ask at a time: with two waiting, the app's replies could not be
      // told apart.
      if (revealWaiting) return;
      setRevealError(null);
      // An ask that cannot reach the app is the same failure to the person.
      const post = doctorBridgePost();
      if (!post) {
        setRevealError(REVEAL_FAILED_TEXT);
        return;
      }
      revealWaiting = true;
      setRevealing(true);
      try {
        post({ type: 'doctor', event: 'revealHelper', path });
      } catch {
        stopRevealWait();
        setRevealError(REVEAL_FAILED_TEXT);
        return;
      }
      // An app that never answers must not leave the button waiting for good.
      revealTimer = setTimeout(() => {
        stopRevealWait();
        setRevealError(REVEAL_FAILED_TEXT);
      }, DOCTOR_TIMEOUT_MS);
    };
    revealAsk.current = askReveal;
    window.addEventListener(DOCTOR_REVEAL_EVENT, onReveal);
    return () => {
      disposed = true;
      stopRevealWait();
      revealAsk.current = null;
      window.removeEventListener(DOCTOR_REVEAL_EVENT, onReveal);
    };
  }, []);

  // The report ages while the page stays open. One timer per report: it
  // re-reads the clock and sets its own successor for as long as that report
  // is on screen, current or old. The system clock itself can move while the
  // page is open — after a clock set back an old report is current again, and
  // the wait starts over from the new clock. The timer belongs to the report
  // itself, not only to its check time, so a report the app sends again with
  // the same time gets a fresh wait. A report that carries no time needs no
  // timer.
  const model = state.kind === 'ready' || state.kind === 'checking' ? state.model : null;
  useEffect(() => {
    if (model === null || model.takenAt === null) return;
    const { takenAt } = model;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const nowMs = Date.now();
      setNow(nowMs);
      timer = setTimeout(tick, doctorClockRecheckDelay(takenAt, nowMs));
    };
    timer = setTimeout(tick, doctorClockRecheckDelay(takenAt, Date.now()));
    return () => clearTimeout(timer);
  }, [model]);

  if (state.kind === 'idle') return null;

  if (state.kind === 'error') {
    return (
      <div className="space-y-1.5 rounded-md border bg-muted/30 p-2.5" data-testid="doctor-card-error">
        <p className="text-[11px] font-medium">Permissions on this Mac</p>
        <p className="text-[10px] text-muted-foreground">{state.message}</p>
      </div>
    );
  }

  if (state.kind === 'loading') {
    return (
      <div className="rounded-md border bg-muted/30 p-2.5" data-testid="doctor-card-loading">
        <p className="text-[11px] font-medium">Permissions on this Mac</p>
        <p className="text-[10px] text-muted-foreground">Checking with the Digby agent…</p>
      </div>
    );
  }

  return (
    <DoctorChecklist
      model={state.model}
      busy={Boolean(openingPane) || state.kind === 'checking'}
      openingPane={openingPane}
      paneError={paneError}
      revealError={revealError}
      revealing={revealing}
      now={now}
      onRefresh={() => {
        setPaneError(null);
        setRevealError(null);
        setAttempt((n) => n + 1);
      }}
      onOpenPane={(pane) => {
        const post = doctorBridgePost();
        if (!post) {
          setPaneError('The permission check is not available here.');
          return;
        }
        setPaneError(null);
        setOpeningPane(pane);
        try {
          post({ type: 'doctor', event: 'openPane', pane });
        } catch {
          setOpeningPane(null);
          setPaneError('System Settings could not be opened automatically — open System Settings → Privacy & Security by hand.');
          return;
        }
        // An app that never answers must not leave every pane button disabled.
        stopPaneTimer();
        paneTimer.current = setTimeout(() => setOpeningPane((current) => (current === pane ? null : current)), DOCTOR_TIMEOUT_MS);
      }}
      onRevealHelper={
        canRevealHelperAt(state.model.helperPath)
          ? () => revealAsk.current?.(state.model.helperPath)
          : undefined
      }
    />
  );
}
