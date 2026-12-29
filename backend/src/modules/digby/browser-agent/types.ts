/**
 * Browser Agent — shared types
 *
 * Digby's browser-use feature. GLM-5.3 (open-source, reasoning_effort:"high") drives
 * a real web browser through a small, driver-agnostic action vocabulary. Two drivers
 * implement that vocabulary:
 *   - CloudBrowserDriver — BrightData's cloud scraping browser via the Digby MCP
 *     gateway (browser_* tools). Always available; great for public web + anti-bot.
 *   - LocalBrowserDriver — the user's own Mac, via the paired Digby iMessage agent
 *     (Playwright). Runs Digby's OWN persistent browser profile on that Mac —
 *     logged in wherever the user signed in THROUGH Digby before; it is NOT the
 *     user's everyday Chrome/Safari profile.
 *   - (handoff) the computer agent — the user's REAL desktop: their actual browser
 *     with its existing logins, Mail, Finder, any installed app, driven by
 *     screenshots + clicks/keys (computer-agent/). The router can pick it as a
 *     third destination (kind 'computer'); the glm-loop hands the task over.
 *
 * The router REASONS (no hardcoded trigger words) about which driver fits the task
 * given the drivers actually available to this user.
 */

/**
 * The driver-agnostic browser action vocabulary GLM-5.3 is given as tools.
 *
 * `ping` and `restart` (ticket 14e25b25) are NOT model tools — they are the
 * desktop sidebar's internal health actions, dispatched by the driver's
 * ping()/restart() and by the glm-loop's dispatch-timeout recovery. They live
 * in this union so the typed action path (DesktopSidebarDriver.execute) can
 * carry them; they are deliberately absent from BROWSER_TOOL_SCHEMA.
 */
export type BrowserActionName =
  | 'navigate'
  | 'get_content'
  | 'click'
  | 'type'
  | 'select_option'
  | 'press_key'
  | 'wait'
  | 'scroll'
  | 'screenshot'
  | 'extract'
  | 'upload'
  | 'download'
  | 'list_tabs'
  | 'new_tab'
  | 'switch_tab'
  | 'close_tab'
  | 'ask_user'
  | 'done'
  | 'ping'
  | 'restart';

export interface BrowserAction {
  name: BrowserActionName;
  /** navigate */
  url?: string;
  /** upload (ticket b887f84b): where the file comes from — exactly one of these. */
  fileId?: string;
  chatFileId?: string;
  /** upload: an optional file name the model wants (the source's name wins for id sources). */
  fileName?: string;
  /** upload: resolved bytes — set by the backend resolver, never by the model. */
  uploadFile?: BrowserUploadFile;
  /** get_content / extract */
  format?: 'text' | 'html' | 'snapshot';
  /** click / type / scroll target (local Playwright driver: CSS/text selector) */
  selector?: string;
  /** click / type target on the cloud BrightData browser: an element ref from a snapshot (e.g. "e12") */
  ref?: string;
  /**
   * Human-readable description of the element a cloud `click`/`type` targets —
   * the text after the role in a snapshot line (`- button "Submit" [ref=e8]`
   * → `Submit`). BrightData's MCP tools REQUIRE it (`element` is in their zod
   * schema with no default: omitting it is a -32602 parameter-validation error
   * and no click happens — ticket 5f69fdc4). It is only a label: the browser
   * resolves the target from `ref` alone. The cloud driver falls back to the
   * snapshot's own description for that ref, then to the ref itself, so the
   * param is never absent.
   */
  element?: string;
  /** type */
  text?: string;
  /** type — clear existing input text before typing (default true) */
  clear?: boolean;
  /** type — press Enter after typing (e.g. submit a search box) */
  submit?: boolean;
  /** select_option — option value, visible label, or 0-based index for native <select> or ARIA comboboxes */
  value?: string;
  label?: string;
  index?: number;
  /** press_key — named key (Enter, Tab, Escape, ArrowDown, Space, Backspace, …) and optional modifiers */
  key?: string;
  modifiers?: string[];
  /** wait — bounded wait in seconds (0.5–10) for dynamic SPA/form hydration */
  seconds?: number;
  /** scroll */
  direction?: 'up' | 'down' | 'top' | 'bottom';
  amount?: number;
  /** extract — what to pull out of the page */
  instruction?: string;
  /** ask_user / done — message/answer to the user */
  message?: string;
  /** the model's own short rationale for this step (shown to the user for transparency) */
  reasoning?: string;
  /** Optional 0-based tab index for multi-tab drivers (e.g. macOS native sidebar browser). */
  tabIndex?: number;
  /** Optional stable tab ID for multi-tab drivers. */
  tabId?: string;
  /** Optional activate flag for `new_tab` (defaults to true). */
  activate?: boolean;
  /** Optional flag on `navigate` to open in a fresh tab. */
  newTab?: boolean;
  /** Optional flag to run an action on a background tab without switching focus. */
  background?: boolean;
}

export interface BrowserObservation {
  ok: boolean;
  driver: 'cloud' | 'local' | 'hosted' | 'desktop';
  action: BrowserActionName;
  /** current page URL after the action, when known */
  url?: string;
  /** text / html / extracted content returned by the action */
  content?: string;
  /** base64 image (screenshot action) — PNG unless screenshotMime says otherwise */
  screenshotBase64?: string;
  /** MIME of screenshotBase64 when the driver knows it (agent ≥ 0.4.1 returns
   *  JPEG for live-view captures); absent = PNG. */
  screenshotMime?: string;
  /** Ticket 3676aa63 — `download` action: the file's raw bytes (base64) fetched
   *  directly with the browser session's own cookies (never through page JS),
   *  plus the byte count and the name/MIME the server suggested. The glm-loop
   *  stores them as a GeneratedFile and NEVER passes the base64 to the model. */
  downloadBase64?: string;
  downloadBytes?: number;
  downloadFilename?: string;
  downloadMime?: string;
  /** links discovered (snapshot/get_content), kept compact for the model */
  links?: Array<{ text: string; href: string }>;
  error?: string;
  /** true when content was clipped to fit the model context */
  truncated?: boolean;
  /** LOCAL driver only (agent ≥ 0.5.0, ticket 4258335e): which browser
   *  ACTUALLY drove this action — 'attached' = a dedicated new tab of the
   *  user's everyday Chrome (CDP attach); 'digby-profile' = Digby's own
   *  persistent profile (the default and the attach fallback). The disclosure
   *  wording branches on the ACTUAL mode, never on what was requested. */
  mode?: 'digby-profile' | 'attached';
  /** True when routed through the BrightData escalation proxy after a bot block. */
  proxyUsed?: boolean;
  /** DESKTOP driver only (ticket 14e25b25, `ping` action): the sidebar
   *  web-view health read-back from the Swift JS round-trip — present only on
   *  a successful ping. The dispatch-timeout recovery uses it to tell a hung
   *  web view from a lost result envelope. */
  health?: { jsAlive: boolean; isLoading: boolean; estimatedProgress: number };
  /** DESKTOP driver only (ticket 14e25b25, `restart` action): true when this
   *  action re-created the sidebar WKWebView. */
  restarted?: boolean;
  /** Open tabs snapshot when supported by the driver (macOS sidebar / hosted). */
  tabs?: BrowserTabInfo[];
  /** Active 0-based tab index when `tabs` is reported. */
  activeTabIndex?: number;
}

/** Actions that mutate page/site state — surfaced to the UI for transparency. */
export const STATE_CHANGING_ACTIONS: Set<BrowserActionName> = new Set(['click', 'type', 'select_option', 'press_key', 'upload']);

/** Ticket b887f84b — the `upload` action's resolved payload (set by the backend
 *  resolver BEFORE the driver runs; the model only names a source id). */
export interface BrowserUploadFile {
  name: string;
  mimeType: string;
  /** base64 bytes */
  dataBase64: string;
}

/** Model-facing shape of the `upload` action — exactly one source field. */
export interface BrowserUploadSource {
  /** Digby generated-file id (create_document / generate_image / list_files). */
  fileId?: string;
  /** Durable chat upload id (list_chat_uploads). */
  chatFileId?: string;
  /** Public https URL to fetch the bytes from. */
  url?: string;
}

/**
 * A driver's CURRENT interaction ceiling (feedback c3c06260):
 *   - 'cdp'               — fully interactive live session (click/type/scroll/screenshot work)
 *   - 'zone-blocked'      — the cloud BrightData zone rejected this server's egress IP
 *   - 'disabled-by-config'— interactive mode is off by server config (knowable BEFORE
 *                           the first navigate — the eager read-only signal)
 *   - 'unavailable'       — interaction failed for a transient/non-zone reason
 */
export type BrowserInteractionCapability = 'cdp' | 'zone-blocked' | 'disabled-by-config' | 'unavailable';

/** A driver executes the action vocabulary against some browser backend. */
export interface BrowserDriver {
  readonly kind: 'cloud' | 'local' | 'hosted' | 'desktop';
  /** Cheap liveness/capability check. */
  isAvailable(): Promise<boolean>;
  execute(action: BrowserAction): Promise<BrowserObservation>;
  /** Best-effort cleanup (close the remote/local browser session). */
  close(): Promise<void>;
  /**
   * True once an INTERACTIVE action (click/type/scroll/screenshot) was refused
   * because the driver has no live interactive session (a capability limit, not
   * a page error). The glm-loop watches this to re-route to a fallback driver.
   * Optional — drivers that are always fully interactive omit it.
   */
  wasInteractiveRefused?(): boolean;
  /**
   * CDP-attach (4258335e): why a requested attach will NOT be honored (agent
   * too old / unknown version) — surfaced in the session's localBrowserStatus.
   * Null when attach runs or was never requested. Only the local driver
   * implements it.
   */
  attachNote?(): string | null;
  /**
   * The driver's CURRENT interaction ceiling — see BrowserInteractionCapability.
   * Optional; when present the glm-loop surfaces a hard capability notice at the
   * end of any session whose final driver cannot interact.
   */
  interactionCapability?(): BrowserInteractionCapability;
  /**
   * Headed escalation (UI Phase 6b): make the live page VISIBLE to the user so
   * they can act on it by hand (login/2FA). The local Mac driver relaunches its
   * headless-by-default browser HEADED on the same persistent profile with the
   * current URL restored (agent v0.4.0+). Best-effort and additive: resolves
   * false — never throws — when the driver/agent cannot comply (old agent,
   * env-forced headless, no live page). Only the local driver implements it.
   */
  popOutHeaded?(): Promise<boolean>;
  /**
   * Live view (2026-09-09 — owner: "why don't we have the visual showing as the
   * browser actions occur?"): a screenshot of the CURRENT page taken purely for
   * the UI after an action, independent of the model's own `screenshot` tool
   * (which it is told to use sparingly). The glm-loop calls it after every
   * executed action and emits the frame as a `live: true` browser-observation.
   * Best-effort: resolves null (never throws) when the driver has nothing to
   * show — no page yet, an unchanged page (cloud dedupes per URL), a capture
   * failure. Drivers that cannot render pixels simply omit it.
   */
  liveView?(): Promise<LiveViewFrame | null>;
  /**
   * AGT-4 — in-app takeover: true when the user can take over this session's
   * live page from the chat (mouse, keyboard and scroll forwarded into a
   * browser Digby controls). Only the hosted browser implements it: the cloud
   * BrightData browser runs behind an MCP gateway with no coordinate input
   * (and is read-only in the default configuration), and the local Mac driver
   * keeps its pop-out-on-the-Mac behaviour.
   */
  takeoverCapable?(): boolean;
  /**
   * AGT-4 — true when the agent may type a user's sign-in details (from the
   * private credential form or a saved login) into this browser. Only a
   * browser Digby runs itself qualifies: values never transit a third-party
   * browser proxy or a device command queue.
   */
  credentialFillCapable?(): boolean;
  /**
   * Ticket 14e25b25 — health probe: a cheap round-trip with its OWN short
   * deadline that answers even when the web view is hung (the desktop
   * sidebar's Swift side imposes the deadline; a JS error still counts as
   * alive). The glm-loop calls it after a dispatch timeout to tell a hung
   * web view from a lost result envelope. Optional — only the desktop
   * sidebar driver implements it.
   */
  ping?(): Promise<BrowserObservation>;
  /**
   * Ticket 14e25b25 — hard restart: re-create the driver's web view (the
   * cure for a web view ping just proved hung). The glm-loop attempts it
   * ONCE per session, before the 2-strike unresponsive abort ends the run.
   * Optional — only the desktop sidebar driver implements it.
   */
  restart?(): Promise<BrowserObservation>;
  /**
   * True when the driver exposes full multi-tab awareness & control
   * (`list_tabs`, `new_tab`, `switch_tab`, `close_tab`, plus optional `tabIndex`
   * targeting on standard actions).
   */
  multiTabCapable?(): boolean;
  /** Ticket b887f84b — true on a driver that can set a page's file input
   *  (`upload` action). Omitted/false ⇒ the loop refuses the action with a
   *  plain "not supported" reason instead of letting the model improvise. */
  uploadCapable?(): boolean;
  /** Ticket 3676aa63 — true on a driver that can fetch a URL's raw bytes with
   *  the session's own cookies (`download` action — hosted Chromium /
   *  desktop sidebar). Omitted/false ⇒ the loop refuses the action with a
   *  plain "not supported" reason. */
  downloadCapable?(): boolean;
  /** Optional native client browser platform ('mac' | 'ios' | 'ipados' | 'android'). */
  clientPlatform?(): string;
  /** Optional native client browser target clientId. */
  targetClientId?(): string | undefined;
}

/** One tab open in a multi-tab browser context (macOS native sidebar or hosted Chromium). */
export interface BrowserTabInfo {
  index: number;
  id?: string;
  url: string;
  title: string;
  active: boolean;
  isLoading?: boolean;
  agentDriving?: boolean;
}

/** One live-view capture for the browser panel. */
export interface LiveViewFrame {
  screenshotBase64: string;
  /** 'image/png' | 'image/jpeg' */
  mime: string;
  url?: string;
  tabs?: BrowserTabInfo[];
  proxyUsed?: boolean;
}

/** Explicit caller override for which browser surface should execute browser_task. */
export type BrowserTarget = 'auto' | 'in_app' | 'cloud' | 'local' | 'computer';

export interface BrowserAgentInput {
  userId: string;
  chatId: string | null;
  message: string;
  attachment?: unknown;
  sessionId?: string | null;
  /** Optional explicit destination override: 'in_app' prefers native macOS sidebar
   *  then hosted Cloud Browser (never hijacks Mac screen via computer_task);
   *  'cloud' prefers hosted Cloud Browser then cloud reader; 'local' targets
   *  paired Playwright; 'computer' targets full desktop; 'auto' (default) reasons. */
  target?: BrowserTarget;
  /** ea3ad8a8 — the hosted hardened browser's per-session context key.
   *  `chat:<chatId>` for plain chats, `session:<sessionId>` for coding runs.
   *  Set by the callers; when absent the router never offers the hosted
   *  destination (legacy behavior unchanged). */
  sessionKey?: string | null;
  /** SSE emitter from the controller — (type, data) => void. */
  sendEvent: (type: string, data: any) => void;
  /** Cap loop steps below the default (tool-delegated sub-sessions run bounded). */
  maxSteps?: number;
  /** Wall-clock budget in ms — past it, tools are dropped so the model must answer. */
  deadlineMs?: number;
  /** false = skip the per-action live-view captures (default on). */
  liveView?: boolean;
  /** Per-task CDP-attach opt-in (ticket 4258335e): run the local session in a
   *  dedicated new tab of the user's EVERYDAY Chrome on their Mac. Requires a
   *  ≥0.5.0 agent AND the owner-side master switch on the Mac; falls back to
   *  Digby's own profile otherwise (the result reports the ACTUAL mode). */
  attach?: boolean;
  /** Multi-Mac (2026-09-24): target a specific paired Mac by label/name/id.
   *  Omit to use the default Mac (single-Mac users see zero change). */
  device?: string;
  /** SUP-1: true when no real person's turn is behind this run (schedule/hook/wake). */
  unattended?: boolean;
  /** Multi-device client browser hint: prefer the native client browser
   *  (macOS sidebar, iOS WKWebView, or Android WebView) matching this clientId. */
  preferredClientId?: string;
  /** Ticket 8fe9429c (2026-09-25): the DEVICE-INPUT mode the COMPUTER
   *  destination runs in when the router hands the task to the computer
   *  agent. 'observe' = camera-only (screenshots/uia_tree reads; every input
   *  action refused at the computer-loop dispatch gate) — the mode a delegated
   *  read-only worker's session runs in, so an observation sub-task can never
   *  click/type/quit apps on the user's desktop. Absent = 'full' (the
   *  historical behavior). Applies ONLY to the computer handoff — the cloud /
   *  local Digby-profile browser drivers are unaffected. */
  computerInputMode?: 'full' | 'observe';
  /** cu-diag 2026-09-25 fix #6 — passed through to the COMPUTER handoff only:
   *  a machine-triggered run becomes camera-only when the owner appears
   *  active on the device (OWNER_PRESENCE_GATE_DISABLED=1 kills it). */
  machineTriggered?: boolean;
  /** cu-diag fix #6 — who is driving (recorded next to the device use-lock so
   *  a contending session's refusal can name the holder). Computer handoff only. */
  holder?: { chatId?: string | null; lane?: string | null };
}

export type BrowserAgentStopReason =
  | 'done'
  | 'model_answer'
  | 'ask_user'
  | 'confirm_handoff'
  | 'max_steps'
  | 'deadline'
  | 'captcha'
  | 'degenerate'
  /** Ticket c9493f91: the agent's final turn was its own working notes (reasoning about
   *  what to do next), not a report — withheld, wrap-up asked to write the report instead. */
  | 'reasoning_leak'
  | 'sidebar_unresponsive'
  | 'unavailable'
  | 'computer_handoff'
  | 'wrap_up';

/** Per-stage timing breakdown for browser-agent profiling (Phase 4A / G18). */
export interface BrowserAgentStageTiming {
  /** Time spent selecting/connecting the browser driver and initializing run state (ms). */
  connectMs: number;
  /** Cumulative time spent waiting on browser-agent LLM turns, including wrap-up (ms). */
  modelMs: number;
  /** Cumulative time spent executing browser actions and live-view captures (ms). */
  actionMs: number;
  /** Total browser tool steps executed in this session. */
  totalSteps: number;
  /** Ticket b887f84b — the step cap this run ran under (absent on older shapes). */
  maxSteps?: number;
  /** Why the browser session loop terminated. */
  stopReason: BrowserAgentStopReason;
}

export interface BrowserAgentResult {
  finalResponse: string;
  elapsed: number;
  title?: string | null;
  /** 'computer' = the router handed the task to the computer agent (the user's
   *  real desktop) instead of a browser driver (2026-09-09).
   *  'desktop' = native Safari/WebKit WKWebView sidebar inside Digby.app. */
  driverUsed: 'cloud' | 'local' | 'computer' | 'hosted' | 'desktop';
  /** Why this driver was chosen (the router's reason — surfaced for transparency,
   *  feedback 2027d98d). */
  driverReason?: string;
  /** Local (paired-Mac) browser availability at selection time — lets the caller
   *  answer "why didn't my Mac's browser engage?" (feedback 2027d98d). */
  localBrowserStatus?: string;
  /** Hard, cause-naming notice present when the session's final driver could not
   *  interact (click/type/scroll/screenshot) and no fallback driver engaged;
   *  absent on fully-interactive sessions (feedback c3c06260). */
  capabilityNotice?: string;
  /** Ticket ccd634fb: the session ran on a read-only cloud driver but the limit never bit —
   *  no interactive action was refused, the model finished with a `done` answer and did not flag
   *  that the task needed interaction. A one-line fact for the result HEADER instead of the hard
   *  capabilityNotice banner (which read as a FAILED tool on a successful page read). */
  readOnlyNote?: string;
  /** True when the caller requested CDP-attach mode for this task (4258335e). */
  attachRequested?: boolean;
  /** Which local browser ACTUALLY drove (from the agent's observations):
   *  'attached' = the user's everyday Chrome; 'digby-profile' = Digby's own
   *  profile. Undefined when no local observation reported a mode (cloud run,
   *  computer handoff, or a pre-0.5.0 agent). */
  localBrowserMode?: 'digby-profile' | 'attached';
  /** Ticket 8fe9429c — true when the COMPUTER destination ran in OBSERVE-ONLY
   *  mode (computerInputMode 'observe': camera on the user's desktop, every
   *  input action refused). Undefined for browser-driver runs. */
  computerObserveOnly?: boolean;
  /** Ticket a544f308 (2026-11-06): the HANDED-OFF computer run's platform,
   *  carried through verbatim from ComputerAgentResult.platform.
   *
   *  Without this the handoff silently dropped the typed fact 2d461d80 added,
   *  so the caller's attached-screenshot caption fell back to "Your Mac" for a
   *  WINDOWS capture — the exact defect the parent ticket fixed one path over.
   *  Undefined for browser-driver runs and for a handoff that selected no
   *  device (same contract as ComputerAgentResult.platform). */
  computerPlatform?: 'macos' | 'windows';
  steps: number;
  /** Ticket b887f84b — the step cap this run ran under (so a caller can say "step N of M"). */
  maxSteps?: number;
  /** Structured per-stage timing breakdown (kept off user-facing replies). */
  stageTiming?: BrowserAgentStageTiming;
  /** Ticket cbcaeca0 — false when the session ended WITHOUT the sub-agent's own
   *  usable answer (budget / deadline exhausted before a report, a hung sidebar, a
   *  wrap-up that produced nothing usable). A stop reason alone cannot say this:
   *  a model that answers on its LAST allowed step still records 'max_steps'.
   *  Whenever this is false, the tool-result header opens with a
   *  `[BROWSER_TASK — INCOMPLETE …]` line (a stop-reason-specific wording where one
   *  exists, a generic one otherwise). */
  finished?: boolean;

  /** Ticket c9493f91: every page load the HARNESS observed (one entry per executed
   *  `navigate` action), stamped with the harness clock in UTC. The caller reads a
   *  load's time from here instead of asking the sub-agent to look it up — that
   *  lookup is what sent the agent into a reasoning stall. Newest-last, at most
   *  BROWSER_PAGE_LOADS_MAX entries. Absent when the session loaded no page. */
  pageLoads?: BrowserPageLoad[];
}

/** One page load as the harness saw it (ticket c9493f91). */
export interface BrowserPageLoad {
  /** Final URL after redirects, credential-scrubbed. */
  url: string;
  /** ISO-8601 UTC instant the load finished — harness clock, never the model's guess. */
  at: string;
  /** False when the driver reported an error (blocked, unreachable, timed out). */
  ok: boolean;
  /** Short driver error text when ok is false. */
  error?: string;
}
