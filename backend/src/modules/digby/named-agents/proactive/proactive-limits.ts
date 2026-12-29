/**
 * SUP-5 proactive agents (ported from public 1af965b / PR #127) — settings,
 * bounds and vocabularies.
 *
 * LEAF: no imports. The route schema, the service, the pass, the schedule
 * dispatch and the frontend's mirror (frontend/lib/named-agents.ts) all read
 * these. Nothing here may pull a database or env chain.
 */

export const PROACTIVE_SOURCES = ['mail', 'calendar', 'documents'] as const;
export type ProactiveSource = (typeof PROACTIVE_SOURCES)[number];

/** Canonical sentinel identifying the hidden account-owned ambient watch agent (homeChatId: null). */
export const ACCOUNT_WATCH_DESCRIPTION = '__digby_account_ambient_watch__';

/** The providers a source can read from. */
export const PROACTIVE_PROVIDERS = ['google', 'microsoft'] as const;
export type ProactiveProvider = (typeof PROACTIVE_PROVIDERS)[number];

/** Every 2, 4 or 8 hours during working hours (plus the morning pass). */
export const PROACTIVE_CADENCE_HOURS = [2, 4, 8] as const;
export type ProactiveCadence = (typeof PROACTIVE_CADENCE_HOURS)[number];

export interface ProactiveSettings {
  sources: Record<ProactiveSource, boolean>;
  cadenceHours: ProactiveCadence;
  /** A pass at the start of each working day. */
  morningPass: boolean;
  /** Working hours, the owner's local time: [start, end). */
  workStartHour: number;
  workEndHour: number;
  /** Monday to Friday only. */
  weekdaysOnly: boolean;
  /** Quiet hours, local: no scheduled pass and no escalation inside [start, end) (wraps midnight). start === end = none. */
  quietStartHour: number;
  quietEndHour: number;
  /**
   * Opt-in follow-up auto-drafting: OFF by default so proactive passes never
   * save unrequested Gmail/Outlook drafts or stage unsolicited draft approval
   * cards unless the user explicitly enables it.
   */
  autoDraftFollowUps: boolean;
}

export const DEFAULT_PROACTIVE_SETTINGS: Readonly<ProactiveSettings> = Object.freeze({
  sources: Object.freeze({ mail: true, calendar: true, documents: false }) as Record<ProactiveSource, boolean>,
  cadenceHours: 4,
  morningPass: true,
  workStartHour: 8,
  workEndHour: 18,
  weekdaysOnly: true,
  quietStartHour: 21,
  quietEndHour: 7,
  autoDraftFollowUps: false,
});

export const PROACTIVE_LIMITS = Object.freeze({
  // ── Bounded reads, per pass ──
  /** Received mail listed (newest first) inside the window. */
  inboxMax: 20,
  /** Sent mail listed (for "waiting on someone"). */
  sentMax: 12,
  /** Full message bodies read (unread inbox first). */
  mailBodiesMax: 4,
  /** Characters kept of one mail body. */
  mailBodyChars: 1_500,
  /** Calendar events listed. */
  eventsMax: 15,
  /** Recently changed documents listed. */
  docsMax: 10,
  /** Document texts read. */
  docBodiesMax: 3,
  /** Characters kept of one document. */
  docBodyChars: 3_000,
  /** Received-mail window on a first pass (and the most any pass looks back). */
  inboxLookbackHours: 72,
  /** Sent-mail window ("waiting on someone"). */
  sentLookbackDays: 14,
  /** Calendar: how far ahead a pass looks. */
  eventsAheadHours: 48,
  /** Documents changed within this many days. */
  docsLookbackDays: 7,
  // ── Noise control ──
  /** New findings a single pass may add (the rest wait for a later pass). */
  newPerPassMax: 6,
  /** Follow-up drafts a single pass may write. */
  draftsPerPassMax: 3,
  /** Decisions sent to the owner's inbox per local day, per agent. */
  escalationsPerDayMax: 3,
  /**
   * Production reconcile: decisions sent to the owner's inbox per local day
   * across ALL of their agents (10 agents × 3 would otherwise be 30 cards a
   * day). The owner-interrupt economy still decides how each card is
   * delivered (an immediate DM or the 12 h digest).
   */
  escalationsPerOwnerDayMax: 6,
  /** A decision due within this many hours is URGENT (the owner is told now, not in the 12 h digest). */
  urgentWithinHours: 24,
  /** A sent message unanswered for this long counts as "waiting on someone". */
  waitingThresholdDays: 3,
  /** Snooze bounds (hours). */
  snoozeMinHours: 1,
  snoozeMaxHours: 24 * 14,
  // ── The model ──
  /** Characters of the whole retrieved-content block (after per-item clipping). */
  promptContentChars: 36_000,
  /**
   * The model's output budget. Production reconcile: the Digby seat is a
   * reasoning model (GLM-5.3 cannot turn thinking off; reasoning counts
   * against max_tokens), so the budget leaves room for a 'low'-effort
   * reasoning pass before the JSON (public: 4,000). A cap is a ceiling, not a
   * reservation — only actual output bills.
   */
  modelMaxTokens: 16_000,
  modelTimeoutMs: 120_000,
  // ── Stored finding fields ──
  titleMax: 160,
  summaryMax: 400,
  listItemMax: 200,
  listItemsMax: 8,
  draftSubjectMax: 200,
  draftBodyMax: 2_000,
  optionsMax: 4,
  optionMax: 80,
  recommendationMax: 300,
  /** A pass lease older than this is considered dead (a crashed process). */
  passLeaseMs: 15 * 60_000,
  /** Findings list page: default and ceiling. */
  findingsPageDefault: 50,
  findingsPageMax: 100,
});

export const FINDING_KINDS = ['deadline', 'meeting', 'open_loop', 'decision'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

export const FINDING_STATUSES = ['open', 'done', 'dismissed', 'snoozed'] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export const FINDING_SOURCES = ['gmail', 'outlook', 'google_calendar', 'outlook_calendar', 'google_drive', 'onedrive'] as const;
export type FindingSource = (typeof FINDING_SOURCES)[number];

/** Which proactive source a finding source belongs to. */
export const FINDING_SOURCE_GROUP: Readonly<Record<FindingSource, ProactiveSource>> = Object.freeze({
  gmail: 'mail',
  outlook: 'mail',
  google_calendar: 'calendar',
  outlook_calendar: 'calendar',
  google_drive: 'documents',
  onedrive: 'documents',
});

/** The managed schedule's prompt starts with this marker (the dispatch's fast check, and the Schedules tab's "managed" badge). */
export const PROACTIVE_PASS_MARKER = '[PROACTIVE PASS]';
export const PROACTIVE_PASS_PROMPT =
  `${PROACTIVE_PASS_MARKER} Look through the owner's connected mail, calendar and documents for deadlines, meetings to prepare, open loops and decisions. Managed from the agent's Proactive tab.`;

export function isProactivePassPrompt(prompt: unknown): boolean {
  return typeof prompt === 'string' && prompt.trimStart().startsWith(PROACTIVE_PASS_MARKER);
}

/** The stable dedupe key of a finding. Pure. */
export function findingKey(source: FindingSource, sourceId: string, kind: FindingKind): string {
  return `${source}:${String(sourceId).slice(0, 300)}:${kind}`;
}

const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export function isProactiveCadence(v: unknown): v is ProactiveCadence {
  return typeof v === 'number' && (PROACTIVE_CADENCE_HOURS as readonly number[]).includes(v);
}

/** A stored settings blob read defensively: anything missing or malformed is the default. Pure. */
export function normalizeProactiveSettings(raw: unknown): ProactiveSettings {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : {};
  const d = DEFAULT_PROACTIVE_SETTINGS;
  const src = r.sources && typeof r.sources === 'object' ? r.sources : {};
  const sources = {} as Record<ProactiveSource, boolean>;
  for (const s of PROACTIVE_SOURCES) sources[s] = typeof src[s] === 'boolean' ? src[s] : d.sources[s];
  const workStartHour = isInt(r.workStartHour, 0, 23) ? r.workStartHour : d.workStartHour;
  let workEndHour = isInt(r.workEndHour, 1, 24) ? r.workEndHour : d.workEndHour;
  if (workEndHour <= workStartHour) workEndHour = Math.min(24, workStartHour + 1);
  return {
    sources,
    cadenceHours: isProactiveCadence(r.cadenceHours) ? r.cadenceHours : d.cadenceHours,
    morningPass: typeof r.morningPass === 'boolean' ? r.morningPass : d.morningPass,
    workStartHour,
    workEndHour,
    weekdaysOnly: typeof r.weekdaysOnly === 'boolean' ? r.weekdaysOnly : d.weekdaysOnly,
    quietStartHour: isInt(r.quietStartHour, 0, 23) ? r.quietStartHour : d.quietStartHour,
    quietEndHour: isInt(r.quietEndHour, 0, 23) ? r.quietEndHour : d.quietEndHour,
    autoDraftFollowUps: typeof r.autoDraftFollowUps === 'boolean' ? r.autoDraftFollowUps : d.autoDraftFollowUps,
  };
}

export type ProactiveSettingsPatch = Partial<Omit<ProactiveSettings, 'sources'>> & { sources?: Partial<Record<ProactiveSource, boolean>> };

/**
 * Merge a patch over the current settings, validating the shape. The route
 * schema already refused wrong types; this checks the cross-field rules.
 * Pure.
 */
export function mergeProactiveSettings(current: ProactiveSettings, patch: ProactiveSettingsPatch): { ok: true; settings: ProactiveSettings } | { ok: false; error: string } {
  const next: ProactiveSettings = { ...current, sources: { ...current.sources } };
  if (patch.sources) for (const s of PROACTIVE_SOURCES) if (typeof patch.sources[s] === 'boolean') next.sources[s] = patch.sources[s]!;
  if (patch.cadenceHours !== undefined) {
    if (!isProactiveCadence(patch.cadenceHours)) return { ok: false, error: `Choose every ${PROACTIVE_CADENCE_HOURS.join(', ')} hours.` };
    next.cadenceHours = patch.cadenceHours;
  }
  if (patch.morningPass !== undefined) next.morningPass = patch.morningPass === true;
  if (patch.weekdaysOnly !== undefined) next.weekdaysOnly = patch.weekdaysOnly === true;
  if (patch.workStartHour !== undefined) {
    if (!isInt(patch.workStartHour, 0, 23)) return { ok: false, error: 'Working hours start between 0 and 23.' };
    next.workStartHour = patch.workStartHour;
  }
  if (patch.workEndHour !== undefined) {
    if (!isInt(patch.workEndHour, 1, 24)) return { ok: false, error: 'Working hours end between 1 and 24.' };
    next.workEndHour = patch.workEndHour;
  }
  if (next.workEndHour <= next.workStartHour) return { ok: false, error: 'Working hours must end after they start.' };
  if (patch.quietStartHour !== undefined) {
    if (!isInt(patch.quietStartHour, 0, 23)) return { ok: false, error: 'Quiet hours start between 0 and 23.' };
    next.quietStartHour = patch.quietStartHour;
  }
  if (patch.quietEndHour !== undefined) {
    if (!isInt(patch.quietEndHour, 0, 23)) return { ok: false, error: 'Quiet hours end between 0 and 23.' };
    next.quietEndHour = patch.quietEndHour;
  }
  if (patch.autoDraftFollowUps !== undefined) next.autoDraftFollowUps = patch.autoDraftFollowUps === true;
  return { ok: true, settings: next };
}

/** The sources switched on. Pure. */
export function enabledSources(s: ProactiveSettings): ProactiveSource[] {
  return PROACTIVE_SOURCES.filter((x) => s.sources[x]);
}

export function isFindingKind(v: unknown): v is FindingKind {
  return typeof v === 'string' && (FINDING_KINDS as readonly string[]).includes(v);
}

export function isFindingStatus(v: unknown): v is FindingStatus {
  return typeof v === 'string' && (FINDING_STATUSES as readonly string[]).includes(v);
}

/** A stored status read defensively ('open' for anything unknown). */
export function normalizeFindingStatus(v: unknown): FindingStatus {
  return isFindingStatus(v) ? v : 'open';
}
