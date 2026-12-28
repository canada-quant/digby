/**
 * Computer Agent — shared types
 *
 * Digby's computer-use feature: a vision model sees the user's Mac screen and
 * drives it (click, type, key presses, scroll, open apps) through a small action
 * vocabulary. One driver implements it: LocalComputerDriver — the user's paired
 * Mac via the Digby agent (agentVersion ≥ 0.3.0), over the same agentBroker
 * long-poll channel as iMessage and the local browser.
 *
 * Coordinate contract: the model clicks in IMAGE-PIXEL space of the most recent
 * screenshot (which is downscaled for the model); the Mac agent converts to
 * native screen points itself. The loop never does scaling math.
 */

import type { ResolvedElement } from './elements';

/** The action vocabulary the vision model is given as tools.
 *
 *  W3 (2026-09-25, Windows 0.9.0): two Windows-only members join the union —
 *  'uia_tree' and 'uia_invoke' (UI Automation). They are DISPATCHED but never
 *  offered to the model on macOS (computerToolsForPlatform adds them on the
 *  windows branch only), and the wire methods ride a 0.9.0 dispatch gate — the
 *  macOS agent (0.5.x) can never claim them. */
export type ComputerActionName =
  | 'screenshot'
  | 'click'
  | 'type'
  | 'key'
  | 'paste'
  | 'scroll'
  | 'open'
  | 'uia_tree'
  | 'uia_invoke'
  // AGT-6: act on a LABELLED element by its short id (elements.ts) — offered
  // only while the current screen has a labelled element list (macOS AX
  // elements on the frame, or the last Windows uia_tree read).
  | 'click_element'
  | 'press'
  | 'set_value'
  // Digby Live Phase 1 (native macOS Swift driver): richer desktop gestures
  | 'drag'
  | 'path'
  | 'hold'
  | 'hover'
  | 'window'
  // Digby Live Phase 2: click-through guidance marks & Set-of-Mark badges
  | 'annotate'
  | 'show_numbers'
  // Digby Computer Use: 2x-4x high-resolution redacted zoom crop
  | 'inspect'
  | 'wait'
  | 'ask_user'
  | 'done';

export interface ComputerAction {
  name: ComputerActionName;
  /** click — image-pixel coordinates of the LAST screenshot */
  x?: number;
  y?: number;
  button?: 'left' | 'right';
  clicks?: 1 | 2;
  /** type */
  text?: string;
  /** key — named key (return, tab, space, delete, escape, arrows, home/end, pageup/down, f1-f12) */
  key?: string;
  modifiers?: string[];
  /** scroll */
  direction?: 'up' | 'down';
  amount?: number;
  /** open — app name or URL */
  target?: string;
  /** wait (cu-diag fix #3, 2026-09-25) — seconds to pause before the harness
   *  takes a fresh screenshot; clamped to WAIT_MAX_SECONDS (10) in the loop.
   *  Never dispatched to the device — the loop converts it to a screenshot. */
  seconds?: number;
  /** uia_tree (Windows 0.9.0) — 'foreground' (default) | 'desktop' */
  root?: string;
  /** uia_tree — depth bound (server clamps 1..12; default 6) */
  max_depth?: number;
  /** uia_tree — node-count bound (server clamps 1..1000; default 300) */
  max_nodes?: number;
  /** uia_invoke (Windows 0.9.0) — the target element's UIA runtime_id */
  runtime_id?: number[];
  /** uia_invoke — which UIA pattern to apply to the element */
  pattern?: 'invoke' | 'toggle' | 'expand' | 'select' | 'focus' | 'set_value';
  /** ask_user / done — message to the user */
  message?: string;
  /** the model's short rationale for this step (surfaced for transparency) */
  reasoning?: string;
  /** AGT-6 click_element / press / set_value — the element's short id from
   *  the latest labelled list (the model may send a number). */
  element_id?: string;
  /** AGT-6 press — which action (AXPress / show_menu / toggle / expand …). */
  element_action?: string;
  /** AGT-6 — a description of the target for the GROUNDING seat to resolve
   *  when the model passes no id (separate from `target`, which is open's). */
  element_target?: string;
  /** AGT-6 — the RESOLVED element the driver acts on. Set by the loop from
   *  the labelled element set (planElementAction), never from model input. */
  element?: ResolvedElement;
  /** Digby Live Phase 1 — drag destination in image-pixel coordinates. */
  toX?: number;
  toY?: number;
  /** Digby Live Phase 1 — freehand multi-point path in image-pixel coordinates. */
  points?: Array<{ x: number; y: number }>;
  /** Digby Live Phase 1 — AX window placement geometry + optional app name. */
  width?: number;
  height?: number;
  app?: string;
  /** Digby Live Phase 1 — execution posture override ('drive' | 'background' | 'guide'). */
  mode?: 'drive' | 'background' | 'guide';
  /** Digby Live Phase 2 — annotation op ('box' | 'circle' | 'arrow' | 'step' | 'label' | 'checklist' | 'note' | 'clear' | 'erase' | 'check'). */
  op?: string;
  annotationId?: string;
  items?: string[];
  stepNumber?: number;
  ttlSeconds?: number;
  /** Digby Live Polish — 2x-4x zoom factor for `inspect` high-res redacted crop. */
  zoom?: number;
}

export interface ComputerObservation {
  ok: boolean;
  action: ComputerActionName;
  /** base64 JPEG of the current screen (always present after a successful
   *  dispatched action — the driver auto-screenshots after every action) */
  screenshotBase64?: string;
  /** W3 (Windows 0.9.0): uia_tree observations carry the compact linearized
   *  accessibility tree here INSTEAD of a screenshot (the tree IS the
   *  observation — the agent does not send a frame). macOS never sets it. */
  text?: string;
  /** uia_tree — how many nodes the linearized tree carried (bounded by
   *  max_nodes). Present only on uia_tree observations. */
  node_count?: number;
  /** uia_tree — the structured UiaNode tree (AGT-6 flattens it into the
   *  labelled element list; the model still reads `text`). */
  tree?: unknown;
  /** AGT-6 (Mac agent with the digby-ax helper): the frontmost app's
   *  accessibility elements captured WITH this screenshot, frames in global
   *  points and boxes in this image's pixels. Raw device data — the loop
   *  re-validates it (elements.ts normalizeAxElements). Absent = screenshot
   *  only (older agent, helper missing, permission missing). */
  elements?: unknown;
  elementSource?: 'ax';
  /** AGT-6: why there are (or are not) elements on this frame — e.g.
   *  "accessibility tree: 84 elements from Safari" or "accessibility elements
   *  unavailable: … — screenshots only". */
  axStatus?: string;
  axApp?: string;
  /** AGT-6: what an element action actually did when it was not the plain
   *  element-native path (e.g. "clicked element [12] at its centre instead"),
   *  or the agent's own note. Forwarded to the model in the action result. */
  actionNote?: string;
  /** AGT-6 (future agents): the captured region's origin in screen units,
   *  so UIA rects can be projected onto the frame. */
  screenOriginX?: number;
  screenOriginY?: number;
  imageWidth?: number;
  imageHeight?: number;
  screenWidth?: number;
  screenHeight?: number;
  /** Frontmost app / window at capture time (agent ≥ 0.4.1 — grounds the model
   *  in what the user is ALREADY using, e.g. "Google Chrome"). */
  frontmostApp?: string;
  frontmostWindow?: string;
  /** Multi-display capture (Mac agent ≥ 0.6.1, cu-diag 2026-09-25 fix #1):
   *  which display the frame came from (`displayId` = CGDirectDisplayID,
   *  `displayIndex` = the 1-based screencapture index, `displayCount` = active
   *  displays) and which display OWNS the frontmost window (null = unknown).
   *  When frontmostWindowDisplayId ≠ displayId the model's focus is OFF-CAMERA
   *  — the loop says so loudly instead of counting the unchanged frame as dead
   *  input. Older agents omit all of these (undefined = unknown, never a
   *  split). */
  displayId?: number;
  displayIndex?: number;
  displayCount?: number;
  displayName?: string;
  frontmostWindowDisplayId?: number | null;
  pointerDisplayId?: number | null;
  captureReason?: string;
  /** 6e72d4f4 (Mac agent ≥ 0.9.31): the FULL display list — every enumerated
   *  display with id, 1-based index, name, CG-global point bounds and backing
   *  pixels — so the surface enumerates ALL displays, not just the one
   *  captured. `frontmostWindowFrame` is the frontmost window's point frame
   *  when the probe got it. `captureWarning` is the agent's loud capture-
   *  honesty line (frontmost window off-topology, or an unresolvable capture
   *  target). `captureTarget` names the resolved named target. Older agents
   *  omit all of these (rendered only when present). */
  displays?: Array<{ id: number; index: number; name: string; x: number; y: number; width: number; height: number; pixelWidth: number; pixelHeight: number; scale?: number }>;
  frontmostWindowFrame?: { x: number; y: number; w: number; h: number };
  captureWarning?: string;
  captureTarget?: string;
  /** Owner-presence facts (Mac agent ≥ 0.6.1, cu-diag fix #6): seconds since
   *  the last HID input NOT generated by the agent itself (null = unknown),
   *  the raw OS reading, and whether a remote-control session (Screen
   *  Sharing / TeamViewer) looks attached. Older agents omit these. */
  hidIdleSeconds?: number | null;
  hidIdleRawSeconds?: number | null;
  remoteSession?: { active: boolean; kinds?: string[] };
  error?: string;
  /** Ticket a7f604ab (2026-11-06): WHICH frame this is, typed.
   *
   *  The defect this closes: a probe-triggered rewind could re-present an
   *  OLDER frame as the current screen, and NOTHING on the observation, the
   *  event or the result envelope said which capture it was, which device
   *  produced it, or when it was taken. A caller could not machine-prove
   *  freshness even when the content looked plausible (the incident: taskbar
   *  clocks reading 10/25/2026 and 2/6/2026 against an owner-measured
   *  11/6/2026, on a device pin that was separately proven correct).
   *
   *  Stamped by the harness in computer-loop.ts on every observation that
   *  carries a frame — never by the device, never derived from a caption.
   *  Absent on observations with no frame (uia_tree text reads, refusals). */
  frame?: ComputerFrameProvenance;
}

/** Ticket a7f604ab — per-frame provenance. Three facts a caller needs to
 *  decide whether pixels are LIVE:
 *    • `seq`        — monotonic, session-scoped frame sequence. A frame served
 *                     later with a LOWER seq than one already seen is a
 *                     rewind, provable from the envelope alone.
 *    • `capturedAt` — the HARNESS clock at which this process received the
 *                     frame. Deliberately the harness's own clock, not a
 *                     device-reported time: a device whose wall clock is wrong
 *                     (or whose frame is a replay from its cache) cannot
 *                     falsify it, and it is comparable to the run's own
 *                     timestamps.
 *    • deviceId / device / platform — the paired device that PRODUCED this
 *                     specific frame, from the driver selection. A caption is
 *                     derived state and was demonstrably wrong in this family
 *                     (2d461d80); this is the selection fact.
 */
export interface ComputerFrameProvenance {
  /** 1-based monotonic frame number within this session. */
  seq: number;
  /**
   * Ticket f2bcfdd4 — the SESSION nonce this frame belongs to (`ct_<hex>`,
   * minted once per `runComputerAgentSession`). `seq` alone is session-scoped,
   * so two runs both start at seq 1 and a frame from run A is indistinguishable
   * from run B's by sequence. The nonce makes a frame's PRODUCING RUN a fact: a
   * caller that knows the run it dispatched can reject any frame/report whose
   * nonce differs, which is exactly the "that text belonged to a previous run's
   * screen state" failure it was filed for.
   */
  runNonce: string;
  /** ISO-8601 harness-clock timestamp at frame receipt. */
  capturedAt: string;
  /** The paired agent row that produced the frame (null when unknown). */
  deviceId: string | null;
  /** Human device name (null when unknown — never a platform-default label). */
  device: string | null;
  platform: 'macos' | 'windows' | null;
  /** Ticket a7f604ab: true when this frame is NOT the capture that followed
   *  the most recent dispatched action — i.e. a probe fell back to an older
   *  leg frame and is being re-presented. A caller MUST treat a replayed
   *  frame as historical, never as "the current screen". */
  replay?: true;
  /** When `replay`: how old these pixels were at the moment they were
   *  re-served (ms since `capturedAt`). The fact a caller needs to judge
   *  staleness — deliberately wall-clock AGE, not a capture-count delta: in
   *  the real rewind path the re-served frame is the newest capture the
   *  session ever took (the probe's own final capture returned nothing), so a
   *  "frames behind" count would read 0 and hide the staleness. */
  replayAgeMs?: number;
  /** When `replay`: why the harness could not serve a fresh frame. */
  replayReason?: string;
}

/** Executes the action vocabulary against the paired Mac. */
export interface ComputerDriver {
  execute(action: ComputerAction): Promise<ComputerObservation>;
}

export interface ComputerAgentInput {
  userId: string;
  chatId: string | null;
  message: string;
  /** SSE emitter from the controller — (type, data) => void. */
  sendEvent: (type: string, data: any) => void;
  /** Cap loop steps below the default (tool-delegated sub-sessions run bounded). */
  maxSteps?: number;
  /** Wall-clock budget in ms — past it, tools are dropped so the model must answer. */
  deadlineMs?: number;
  /** Multi-Mac (2026-09-24): target a specific paired Mac by label/name/id.
   *  Omit to use the default Mac (single-Mac users see zero change). */
  device?: string;
  /** Ticket 8fe9429c (2026-09-25) — OBSERVE-ONLY mode for delegated read-only
   *  workers. 'observe' = the vision model may LOOK at the paired screen
   *  (screenshot, uia_tree) but every input action (click, type, key —
   *  including app-quit keystrokes like cmd+q — scroll, open, uia_invoke) is
   *  refused at dispatch and NEVER reaches the device. The live incident: an
   *  observation sub-agent quit Terminal on the harvest Mac, killing a
   *  nohup'd tar+scp transfer. Absent = 'full' (the historical behavior —
   *  the orchestrator/lead runs full computer use). */
  inputMode?: ComputerInputMode;
  /** cu-diag 2026-09-25 fix #6 — owner-presence gate. true = this session was
   *  started by a MACHINE run (supervisor wake, schedule, hook, lane) rather
   *  than a human turn. A machine-triggered session becomes CAMERA-ONLY when
   *  the owner appears to be using the device (recent human HID input, or a
   *  remote-control session attached); an interactive session only gets a
   *  one-line note. Absent = interactive (historical behavior). Kill switch
   *  OWNER_PRESENCE_GATE_DISABLED=1. */
  machineTriggered?: boolean;
  /** cu-diag fix #6 — who is driving: recorded next to the per-device use-lock
   *  so a contending session's busy refusal can NAME the holder (chat id +
   *  lane) instead of "another session". */
  holder?: { chatId?: string | null; lane?: string | null };
  /** 6e72d4f4 (2026-12-01) — per-task capture-target override for a
   *  multi-display Mac: 'auto' | 'main' | 'frontmost' | 'pointer', a 1-based
   *  display index (number or numeric string), or an app/window NAME (capture
   *  the display that window is on). Routed to every computer_screenshot
   *  dispatch; Mac agents ≥ 0.9.31 honor it, older agents ignore it and the
   *  loop says so in the observation. Absent = the agent's default (the
   *  frontmost-window display). */
  captureDisplay?: string | number;
}

/** cu-diag fix #6 — the per-device use-lock holder record (use-lock.ts). */
export interface ComputerUseHolder {
  chatId: string | null;
  lane: string | null;
  /** ISO timestamp the holder took the lock. */
  since: string | null;
}

/** Ticket 8fe9429c — the device-input mode of a computer-use session.
 *  'full'    = the historical behavior: the vision model sees the screen AND
 *              drives it (click/type/key/scroll/open).
 *  'observe' = camera-only: screenshots (and uia_tree reads) allowed; every
 *              synthetic-input action is refused at the dispatch gate. */
export type ComputerInputMode = 'full' | 'observe';

export interface ComputerAgentResult {
  finalResponse: string;
  elapsed: number;
  steps: number;
  /** Paired-Mac availability at selection time — surfaced so the caller can
   *  answer "why didn't computer use engage?" (the localBrowserStatus pattern). */
  localStatus?: string;
  /** Present when the session could not run at all (no usable Mac agent) —
   *  a hard, cause-naming notice for the tool-result surface. */
  capabilityNotice?: string;
  /** Multi-Mac: the human name of the Mac that ran (result headers report it). */
  device?: string;
  /** Ticket 2d461d80 (2026-11-06): the SELECTED device's platform, typed.
   *
   *  Before this field the platform existed only as prose inside
   *  `localStatus`/`finalResponse`, so every consumer that wanted to say
   *  "which machine ran" had to string-match, and the tool-result header
   *  shipped a literal `mac:` prefix on WINDOWS-pinned attempts — the
   *  mismatch a caller read as "the pin was ignored, a Mac served these
   *  frames". Declaring it here makes "which OS did I drive" a fact the
   *  header, the screenshot caption and any calling lane can branch on,
   *  never a guess from narration. Absent when no device was selected
   *  (capability-gate paths — same contract as the device flags below). */
  platform?: 'macos' | 'windows';
  /** Ticket d427c381 (2026-10-27): true when the device was chosen because the
   *  TASK TEXT named it (the `device` param was omitted). The tool-result
   *  header renders the device line LOUDLY so a caller can never mistake
   *  another Mac's healthy capture for the named machine's. */
  deviceAutoBound?: boolean;
  /** Ticket d427c381: paired-device names the task text mentioned (a
   *  multi-name refusal carries the full list; a success carries the bound
   *  name(s)) — rendered into the header when present. */
  taskTextNamedDevices?: string[];
  /** Ticket d427c381: the task text named a DIFFERENT paired device than the
   *  one driven (explicit `device` param wins over prose) — the header warns
   *  about the mismatch. Ticket 7033a285: EXACT whole-identifier mentions
   *  only — a fuzzy hint word or a named label's shared tokens never fires it. */
  taskTextNamesOtherThanParam?: string[];
  /** Ticket 8fe9429c — true when this session ran in OBSERVE-ONLY mode
   *  (inputMode 'observe': screenshots allowed, every input action refused at
   *  the dispatch gate). Absent/undefined = a normal full-control session. */
  observeOnly?: boolean;
  /** Ticket c468f922 (2026-10-28): the selected device's PRE-LOGIN INPUT
   *  capability — `status:'unavailable'` because no privileged helper ships,
   *  and `blockedNow:true` when the device reported it is sitting at a
   *  lock/login screen. Present on every result shape that selected a device
   *  (like the device flags) so a calling lane reads a typed fact instead of
   *  inferring one from a loop that landed nothing. */
  prelogin?: {
    status: 'available' | 'unavailable';
    blockedNow: boolean;
    reason: string;
  };
  /** Ticket cc8f290b — WHAT HAPPENED TO THIS RUN'S INPUT, as one closed
   *  verdict, kept deliberately SEPARATE from `prelogin` above.
   *
   *  `prelogin` answers the per-DEVICE capability question ("can input be
   *  posted at a login window?" — `unavailable` everywhere today because no
   *  helper ships). It says nothing about this run, which is the hole the
   *  incident fell through: two envelopes read `prelogin_input: unavailable`
   *  while a sub-agent claimed it had typed a Terminal command and read its
   *  output. The calling lane could not tell "the owner was active, so the gate
   *  refused every keystroke" from "input was never armed", and those are
   *  opposite: one expires when the owner stops typing, the other does not.
   *
   *  This field is the per-RUN answer, measured by the harness at the only two
   *  exits an input action has (dispatched to the device / refused by the
   *  observe-only gate). Absent when the session never started. */
  input?: {
    kind: 'none_attempted' | 'refused_owner_active' | 'refused_camera_only' | 'proven' | 'unproven';
    /** Input actions that reached the device this run. */
    dispatched: number;
    /** Input actions the observe-only gate refused before dispatch. */
    refused: number;
  };
  /** Ticket c468f922 (owner ruling 2026-10-29): BROKERED REMOTE ACCESS for the
   *  selected device — the OS's own remote channel (macOS Screen Sharing /
   *  Windows RDP), hardened tunnel-only per the owner's TeamViewer-shaped
   *  decision. Deliberately SEPARATE from `prelogin` above: `prelogin` answers
   *  "can this run's input land at a login window?" (still NO — no RFB/RDP
   *  client ships), while this answers "is there a hardened operator channel
   *  that reaches the login window?". A lane must read both, never treat one
   *  as the other — conflating them is the c468f922 bug class. */
  remoteAccess?: {
    /** c468f922 (owner ruling 2026-10-30): the TYPED health state — the
     *  owner's "off / on / unavailable" (plus `blocked`). This is the field a
     *  scheduler must branch on. `ready` alone is NOT enough: `off` and
     *  `unavailable` are both `ready:false`, and they mean opposite things —
     *  `off` is the healthy default (do nothing), `unavailable` is "nobody
     *  reported, do not assume" (don't dispatch blind). Declaring it here
     *  keeps this contract in lockstep with RemoteAccessVerdict, which is what
     *  driver.ts actually returns; omitting it made the typed state
     *  undeclared at exactly the consumer that needs it. */
    state: 'off' | 'on' | 'blocked' | 'unavailable';
    enabled: boolean;
    tunnelOnly: boolean;
    ready: boolean;
    reason: string;
  };
  /** cu-diag fix #6 — present when the session was refused because another
   *  session holds the device (a STRUCTURED non-error: the caller reports who
   *  is driving and retries later). `holder` fields are null when the holder
   *  recorded nothing (legacy holder / Redis hiccup). */
  busy?: {
    holderChatId: string | null;
    holderLane: string | null;
    since: string | null;
    /** How long this contender waited for the lock before giving up (ms). */
    waitedMs: number;
  };
  /** cu-diag fix #6 — the owner-presence verdict at session start (and, for a
   *  machine run, whether the gate turned the session camera-only). */
  ownerPresence?: {
    active: boolean;
    reason: string;
    /** true = a machine-triggered session was switched to observe-only by the gate. */
    gated: boolean;
  };
  /** cu-diag fix #3 (2026-09-25): harness-measured counters for the session —
   *  stamped into the tool-result header so lanes and supervisors reason from
   *  harness FACTS, not the sub-agent's narration. Absent when the session
   *  never started (capability-gate paths). */
  harness?: ComputerHarnessCounters;
  /** Ticket a7f604ab: the session's frame provenance summary. Lets a caller
   *  that never saw an intermediate event still machine-prove what the frames
   *  were: how many were captured, how many had to be REPLAYED (a probe rewind
   *  that could not obtain a fresh capture), which paired device produced them
   *  and when the newest one was captured. Absent when the session never
   *  produced a frame. */
  frameProvenance?: {
    frames: number;
    replays: number;
    deviceId: string | null;
    device: string | null;
    platform: 'macos' | 'windows' | null;
    lastCapturedAt: string | null;
    /** Ticket f2bcfdd4: the nonce of the run that produced these frames. */
    runNonce: string;
  };
  /**
   * Ticket f2bcfdd4 — the GUARANTEED end-of-run capture.
   *
   * The reported failure #3: a sub-agent closed the target window before the
   * frame showing its output was ever observed ("screen changed 15.9% — script
   * executed, output never read"). Per-action frames cannot cover that: the run
   * ends after the action that destroys the evidence. This field records the
   * capture taken at the moment the run ended, while the device lock was still
   * held, so the LAST state the run produced is always observable.
   *
   * `ok:false` is an honest capture failure and never fails the task.
   */
  finalFrame?: {
    capturedAt: string;
    /** Frame sequence of the final capture (the run's newest seq). */
    seq: number;
    ok: boolean;
    /**
     * Ticket f2bcfdd4 (adversarial review A4) — was the OUTPUT of the last
     * input actually seen? `ok` answers "is there a frame of the screen after
     * the last action"; this answers "does that frame show what the action
     * produced". They differ for the ticket's cause (3): a `key`/`click` that
     * closed or replaced the target window leaves a perfectly good frame of
     * the WRONG screen. Absent = not determined (older callers read `ok` only).
     */
    outputObserved?: boolean;
    /** Why `outputObserved` is false — rendered in the header so a caller
     *  reads it without inferring from prose. */
    caveat?: string;
    error?: string;
  };
  /**
   * Ticket f2bcfdd4 (2026-11-07) — the RUN this result belongs to.
   *
   * A calling lane dispatched four computer_task runs and could not tell a
   * CURRENT observation from a stale one: two returned no report at all, one
   * returned text that provably belonged to a PRIOR run's screen state, and one
   * executed its script without the output ever being read. Nothing in the
   * result identified the producing run — `frameProvenance.frames` is a
   * session-scoped count (every run starts at 1) and the body is model
   * narration, so freshness was unanswerable by inspection.
   *
   * Present on EVERY result shape, including the ones that never reached the
   * loop (capability gate, vision unconfigured, lock/login refusal, busy):
   * a refusal must be attributable to the run that asked, too.
   */
  runNonce?: string;
}

/** cu-diag fix #3 — what the harness itself measured during a session. */
export interface ComputerHarnessCounters {
  /** Repeated-action nudges issued (the model's identical action refused). */
  refusedRepeats: number;
  /** Write-path watchdog strikes scored (consecutive-no-change input actions). */
  noChangeStrikes: number;
  /** Frames graded unreadable (solid / contentless captures). */
  degenerateFrames: number;
  /** Last captured frame geometry, "WxH" in image pixels ("" when none). */
  frameGeometry: string;
  /** Displays the agent reported (fix #1 forwards it; null when not stamped). */
  displayCount: number | null;
  /** 6e72d4f4 (agent ≥ 0.9.31): the FULL display enumeration as a compact
   *  header segment — e.g. `1 display: #2 DELL U2723QE 3840×2162 at 0,0` —
   *  so the calling model reads EVERY display, not just the count. Empty
   *  string when the agent sent no list (older agents). */
  displayList?: string;
  /** 6e72d4f4: the agent's latest NON-EMPTY capture-honesty warning
   *  (frontmost window off-topology / unresolvable capture target), verbatim —
 *  the header is the surface a calling lane reads as ground truth, so an
   *  earlier warning stays visible even if a later frame resolved cleanly
   *  (clean() strips brackets/newlines when rendering). Empty when none. */
  captureWarning?: string;
  /** Harness positive-control probes run / passed (fix #2). */
  probesRun: number;
  probesPassed: number;
  /** ticket 09c984d8 (MEDIUM-1): probes that produced a COMPARED FRAME PAIR
   *  (≥1 conclusive leg) — the only ones that may spend MAX_PROBE_ATTEMPTS.
   *  probesRun − probesConclusive = inconclusive dispatches, which extend the
   *  budget instead of spending it. */
  probesConclusive: number;
  /** True once a probe proved input lands on this device this session. */
  inputProven: boolean;
  /** Frontmost-app changes observed on byte-identical frames (positive input evidence). */
  frontmostChanges: number;
  /** Ticket a7f604ab: how many times a probe had to RE-SERVE an older frame
   *  instead of a fresh capture (the rewind this ticket exists for). Each one
   *  is labelled `replay:true` on the frame and never presented as live; the
   *  count makes the condition visible in the result header so a caller can
   *  VOID the attempt instead of trusting a stale screen. Optional so every
   *  existing caller/harness literal keeps its exact shape. */
  probeFrameReplays?: number;
  /** Ticket cc8f290b — DELIVERED vs CAPTURED frames. `frameProvenance.frames`
   *  counts CAPTURES (stamped the moment the harness receives pixels); it says
   *  nothing about how many of them ever reached the model as an IMAGE. The
   *  incident's envelope read `frames: 5` / `frames: 9` while the sub-agent had
   *  no image content at all, because the run's final answer came from the
   *  forced wrap-up call, which stripped every frame before asking. Counting
   *  the vision calls that actually carried an image is the fact that makes
   *  that class visible from the tool result alone.
   *
   *  Optional so every existing caller/harness literal keeps its exact shape. */
  visionCalls?: number;
  /** Vision calls whose request carried at least one image part. */
  visionCallsWithImage?: number;
  /** AGT-6: grounding calls made this session (click_element / press /
   *  set_value with a target description). Absent when none. */
  groundingCalls?: number;
}
